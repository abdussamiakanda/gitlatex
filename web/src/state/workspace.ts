/**
 * Workspace — the in-memory model of the open project.
 *
 * The project is a folder on the gitlatex server's disk. Opening it loads
 * every file into memory; edits are written back in the background (text is
 * debounced, structural changes go out at once), through one serial queue so
 * the disk always sees operations in the order they were made. Git then sees
 * exactly what the editor shows.
 *
 * Empty folders are kept in the model by a hidden `.keep` placeholder that
 * exists only in memory; on disk they are just folders.
 */
import * as server from '../storage/server';
import type { FileKind, ProjectMeta } from '../types';
import type { CompileFile, TexEngine } from '../engine/protocol';
import { basename, dirname, isTextPath, normalisePath, stripExt } from '../utils/paths';
import { base64ToBytes, debounce } from '../utils/misc';
import { templateFiles, TEMPLATES } from '../templates';
import { mergeText } from '../collab/merge';

export interface MemFile {
  path: string;
  kind: FileKind;
  text?: string;
  data?: Uint8Array;
  /** On disk but too large to load; shown in the tree, never sent to the compiler. */
  omitted?: boolean;
  updatedAt: number;
}

export const KEEP = '.keep';

type ChangeKind = 'tree' | 'content' | 'meta';

// Keep the exact disk version separate from the text Monaco normalises.
type TexVersion = { path: string; raw: string | null; tag?: string; paused?: boolean; conflict?: string };
const isTex = (path: string) => /\.tex$/i.test(path);
const normal = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/** Repeated TeX commands and blank lines make an unrestricted diff3 very slow.
 * Find the changed line ranges first. Splice independent ranges and run diff3
 * only over the overlapping region, falling back to review for very large ones.
 */
function mergeTex(base: string, disk: string, local: string) {
  if (local === disk || local === base || disk === base) return mergeText(base, disk, local);
  const lines = (text: string) => text ? text.split(/(?<=\n)/) : [];
  const original = lines(base);
  function interval(text: string) {
    const changed = lines(text);
    const count = Math.min(original.length, changed.length);
    let start = 0, tail = 0;
    while (start < count && original[start] === changed[start]) start++;
    while (start + tail < count && original.at(-1 - tail) === changed.at(-1 - tail)) tail++;
    return { start, end: original.length - tail, changed };
  }
  const a = interval(disk), b = interval(local);
  const [left, right] = a.start <= b.start ? [a, b] : [b, a];
  if (left.end < right.start) {
    const prefix = left.changed.slice(0, left.changed.length - (original.length - left.end));
    return { text: prefix.concat(right.changed.slice(left.end)).join(''), clash: false };
  }
  const end = Math.max(a.end, b.end);
  const tail = original.length - end;
  const count = Math.max(original.length, a.changed.length, b.changed.length) - tail - left.start;
  if (count > 1000) return { text: local, clash: true };
  const middle = (part: string[]) => part.slice(left.start, part.length - tail).join('');
  const result = mergeText(middle(original), middle(a.changed), middle(b.changed));
  return { text: original.slice(0, left.start).join('') + result.text + original.slice(end).join(''), clash: result.clash };
}

/** Per-project editor state that is not part of the project's files. */
interface LocalMeta {
  engine?: TexEngine;
  openTabs?: string[];
  activePath?: string | null;
}

const metaKey = (name: string) => `gitlatex.project.${name}`;
/** Shared with the classic UI (public/js/editor/mainfile.js). */
const mainFileKey = (name: string) => `gitlatex-mainfile:${name}`;

function readLocalMeta(name: string): LocalMeta & { mainFile?: string } {
  try {
    const meta = JSON.parse(localStorage.getItem(metaKey(name)) ?? '{}') as LocalMeta;
    return { ...meta, mainFile: localStorage.getItem(mainFileKey(name)) ?? undefined };
  } catch {
    return {};
  }
}

function writeLocalMeta(p: ProjectMeta) {
  try {
    const meta: LocalMeta = { engine: p.engine, openTabs: p.openTabs, activePath: p.activePath };
    localStorage.setItem(metaKey(p.id), JSON.stringify(meta));
    localStorage.setItem(mainFileKey(p.id), p.mainFile);
  } catch {
    /* storage full / disabled */
  }
}

function forgetLocalMeta(name: string) {
  try {
    localStorage.removeItem(metaKey(name));
    localStorage.removeItem(mainFileKey(name));
  } catch {
    /* ignore */
  }
}

/** Files TeX writes next to the main document; never fed back into a compile. */
export const BUILD_OUTPUT = /\.(aux|log|out|toc|lof|lot|fls|fdb_latexmk|bcf|run\.xml|blg|nav|snm|vrb|xdv|synctex\.gz)$/i;

export class Workspace {
  /** Reports background write failures (set by the controller). */
  static onError: (err: unknown) => void = (err) => console.error(err);

  readonly files = new Map<string, MemFile>();
  private dirty = new Set<string>();
  private listeners = new Set<(kind: ChangeKind, path?: string) => void>();
  private queue: Promise<void> = Promise.resolve();
  private pendingOps = 0;
  /** Local changes are numbered, so refresh() can tell which happened while it read the disk. */
  private seq = 0;
  private changedAt = new Map<string, number>();
  private versions = new Map<string, TexVersion>();
  onDiskEdit?: (path: string) => void;
  onPaused?: (path: string, message: string, disk: string | null) => void;
  onResumed?: (path: string) => void;

  private constructor(public project: ProjectMeta) {}

  // ---- lifecycle -------------------------------------------------------------

  static async open(name: string): Promise<Workspace> {
    const opened = await server.openProject(name);
    const local = readLocalMeta(opened.name);
    const meta: ProjectMeta = {
      id: opened.name,
      name: opened.name,
      createdAt: 0,
      updatedAt: Date.now(),
      mainFile: local.mainFile ?? 'main.tex',
      engine: local.engine ?? 'pdftex',
      hasGit: opened.hasGit,
      openTabs: local.openTabs,
      activePath: local.activePath,
    };
    const ws = new Workspace(meta);
    const now = Date.now();
    for (const f of opened.files) {
      if (isTex(f.path) && f.text !== undefined) ws.versions.set(f.path, { path: f.path, raw: f.text });
      if (f.omitted) ws.files.set(f.path, { path: f.path, kind: 'binary', omitted: true, updatedAt: now });
      else if (f.text !== undefined) ws.files.set(f.path, { path: f.path, kind: 'text', text: f.text, updatedAt: now });
      else ws.files.set(f.path, { path: f.path, kind: 'binary', data: base64ToBytes(f.base64 ?? ''), updatedAt: now });
    }
    for (const dir of opened.folders) {
      if (![...ws.files.keys()].some((p) => p.startsWith(dir + '/'))) {
        ws.files.set(`${dir}/${KEEP}`, { path: `${dir}/${KEEP}`, kind: 'text', text: '', updatedAt: now });
      }
    }
    if (!ws.files.has(meta.mainFile)) {
      meta.mainFile = guessMainFile(ws.textFiles()) ?? meta.mainFile;
      if (!local.engine) meta.engine = detectEngine(ws.getText(meta.mainFile) ?? '');
    }
    return ws;
  }

  /** Create a project folder from a template (or explicit files). Returns the project's name on disk. */
  static async create(
    name: string,
    templateId: string,
    explicit?: { path: string; text?: string; data?: Uint8Array }[],
    opts: { mainFile?: string; engine?: TexEngine; git?: boolean } = {},
  ): Promise<string> {
    const tpl = TEMPLATES.find((t) => t.id === templateId);
    const files = explicit ?? (await templateFiles(templateId));
    const mainFile =
      opts.mainFile ??
      (files.some((f) => f.path === (tpl?.mainFile ?? 'main.tex'))
        ? (tpl?.mainFile ?? 'main.tex')
        : (guessMainFile(files) ?? 'main.tex'));
    const created = await server.createProject(name, files, opts.git ?? true);
    const meta: ProjectMeta = {
      id: created.name,
      name: created.name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainFile,
      engine: opts.engine ?? tpl?.engine ?? 'pdftex',
      openTabs: [mainFile],
      activePath: mainFile,
    };
    writeLocalMeta(meta);
    return created.name;
  }

  static forget(name: string) {
    forgetLocalMeta(name);
  }

  /** Carry editor state over when the project folder is renamed. */
  static renamed(from: string, to: string) {
    const meta = readLocalMeta(from);
    forgetLocalMeta(from);
    try {
      localStorage.setItem(metaKey(to), JSON.stringify({ engine: meta.engine, openTabs: meta.openTabs, activePath: meta.activePath }));
      if (meta.mainFile) localStorage.setItem(mainFileKey(to), meta.mainFile);
    } catch {
      /* ignore */
    }
  }

  // ---- change notification -------------------------------------------------

  subscribe(fn: (kind: ChangeKind, path?: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(kind: ChangeKind, path?: string) {
    for (const l of this.listeners) l(kind, path);
  }

  // ---- persistence -----------------------------------------------------------

  /** Run a disk operation after every operation queued before it. */
  private enqueue(op: () => Promise<unknown>) {
    this.pendingOps++;
    this.queue = this.queue
      .then(op)
      .then(
        () => undefined,
        (err: unknown) => Workspace.onError(err),
      )
      .finally(() => {
        this.pendingOps--;
      });
  }

  private markChanged(path: string) {
    this.changedAt.set(path, ++this.seq);
  }

  private touch(path: string) {
    this.markChanged(path);
    this.dirty.add(path);
    this.project.updatedAt = Date.now();
    this.scheduleSave();
  }

  private scheduleSave = debounce(() => void this.flush(), 700);

  /** Write pending edits now; resolves once the disk has everything. */
  async flush(): Promise<void> {
    this.scheduleSave.cancel();
    this.queueWrites(() => true);
    await this.queue;
  }

  /** Queue the pending writes of the dirty paths that match. */
  private queueWrites(match: (path: string) => boolean) {
    for (const p of [...this.dirty]) {
      if (!match(p)) continue;
      this.dirty.delete(p);
      const f = this.files.get(p);
      if (!f || basename(p) === KEEP) continue;
      const content = f.kind === 'text' ? (f.text ?? '') : f.data;
      if (typeof content === 'string' && isTex(p)) {
        const version = this.versions.get(p) ?? { path: p, raw: null };
        this.versions.set(p, version);
        this.enqueue(() => this.saveTex(p, version));
      } else if (content !== undefined) this.enqueue(() => server.writeFile(p, content));
    }
  }

  /** Read just the active file. A late reply must never undo typing or a Git refresh. */
  async refreshTex(path: string, force = false) {
    const version = this.versions.get(path);
    const file = this.files.get(path);
    if (!version || !file || this.pendingOps || this.dirty.has(path)) return;
    const disk = await server.readTextVersion(this.project.id, path, force ? undefined : version.tag);
    if (!disk || this.pendingOps || this.dirty.has(path) || this.files.get(path) !== file || this.versions.get(path) !== version) return;
    if (disk.raw === null) throw new Error('The file was moved or deleted on disk.');
    version.tag = disk.tag;
    version.raw = disk.raw;
    this.acceptDiskText(path, normal(disk.raw));
  }

  private acceptDiskText(path: string, text: string) {
    const file = this.files.get(path);
    if (file?.text === undefined || normal(file.text) === text) return;
    this.files.set(path, { ...file, text, updatedAt: Date.now() });
    this.onDiskEdit?.(path);
    this.emit('content', path);
  }

  private pauseTex(version: TexVersion, message: string, disk: string | null = null) {
    if (this.versions.get(version.path) !== version) return;
    this.dirty.add(version.path);
    version.paused = true;
    version.conflict = disk ?? undefined;
    this.onPaused?.(version.path, message, disk);
  }

  /** A queued rename still needs to write to the old path, but edits follow the new one. */
  private async saveTex(path: string, version: TexVersion, reviewed?: string) {
    const project = this.project.id;
    const present = () => this.versions.get(version.path) === version;
    const pause = (message: string, disk?: string) => this.pauseTex(version, message, disk);
    try {
      if (version.conflict !== undefined && reviewed === undefined) {
        return pause('Review the conflicting versions before saving.', version.conflict);
      }
      for (let attempt = 0; attempt < 3 && present(); attempt++) {
        const expected = reviewed ?? version.raw;
        const local = normal(this.getText(version.path) ?? '');
        const raw = (expected?.startsWith('\uFEFF') ? '\uFEFF' : '') +
          (expected?.includes('\r\n') ? local.replace(/\n/g, '\r\n') : local);
        try {
          await server.writeFile(path, raw, { project, expected });
          version.raw = raw;
          version.tag = undefined;
          this.resume(version);
          return;
        } catch (error) {
          if (!(error instanceof server.ServerError) || error.status !== 409) throw error;
        }
        const disk = await server.readTextVersion(project, path);
        if (!present()) return;
        if (disk?.raw == null) return pause('The file was moved or deleted on disk.');
        if (reviewed !== undefined) return pause('The file changed again. Review the latest version.', disk.raw);
        // Use the latest keystrokes, including any typed during the failed request.
        const mine = normal(this.getText(version.path) ?? '');
        const theirs = normal(disk.raw);
        const merged = expected === null ? { text: mine, clash: mine !== theirs } : mergeTex(normal(expected), theirs, mine);
        if (merged.clash) return pause('The same lines changed on disk and in the editor.', disk.raw);
        version.raw = disk.raw;
        version.tag = disk.tag;
        this.acceptDiskText(version.path, merged.text);
        if (merged.text === theirs) return this.resume(version);
      }
      pause('The file keeps changing on disk. Try saving again.');
    } catch (error) {
      pause(error instanceof Error ? error.message : String(error));
    }
  }

  private resume(version: TexVersion) {
    if (version.paused) this.onResumed?.(version.path);
    version.paused = false;
    version.conflict = undefined;
  }

  /** null selects the disk copy. A merged result can only replace the revision that was reviewed. */
  resolveTex(path: string, disk: string, local: string, result: string | null) {
    const version = this.versions.get(path);
    if (version?.conflict !== disk || this.getText(path) !== local) return false;
    this.dirty.delete(path);
    if (result === null) {
      version.raw = disk;
      version.tag = undefined;
      this.acceptDiskText(path, normal(disk));
      this.resume(version);
      // Re-read in case the file changed while the comparison was open.
      void this.refreshTex(path, true).catch(Workspace.onError);
    } else {
      this.acceptDiskText(path, normal(result));
      this.enqueue(() => this.saveTex(path, version, disk));
    }
    return true;
  }

  get hasPausedWrites() {
    return [...this.versions.values()].some((v) => v.paused);
  }

  get hasPendingWrites() {
    return this.dirty.size > 0 || this.pendingOps > 0;
  }

  // ---- queries ---------------------------------------------------------------

  get(path: string) {
    return this.files.get(path);
  }

  getText(path: string): string | undefined {
    return this.files.get(path)?.text;
  }

  /** Visible file paths (without folder placeholders), sorted. */
  paths(): string[] {
    return [...this.files.keys()].filter((p) => basename(p) !== KEEP).sort();
  }

  /** All folders implied by the file paths (including empty ones). */
  folders(): string[] {
    const out = new Set<string>();
    for (const p of this.files.keys()) {
      let d = dirname(p);
      while (d) {
        out.add(d);
        d = dirname(d);
      }
    }
    return [...out].sort();
  }

  textFiles(ext?: string): { path: string; text: string }[] {
    const out: { path: string; text: string }[] = [];
    for (const f of this.files.values()) {
      if (f.kind === 'text' && f.text !== undefined && (!ext || f.path.endsWith(ext))) out.push({ path: f.path, text: f.text });
    }
    return out;
  }

  exists(path: string) {
    return this.files.has(path) || this.folders().includes(path);
  }

  /**
   * Snapshot of the project for the compiler (copies binary data). Build
   * output from earlier compiles (the PDF, .aux, .log, …) is left out: the
   * engine keeps its own, and a stale one from another engine can break a run.
   */
  compileFiles(): CompileFile[] {
    const pdf = stripExt(this.project.mainFile) + '.pdf';
    const out: CompileFile[] = [];
    for (const f of this.files.values()) {
      if (basename(f.path) === KEEP || f.omitted || f.path === pdf || BUILD_OUTPUT.test(f.path)) continue;
      if (f.kind === 'text') out.push({ path: f.path, data: f.text ?? '' });
      else if (f.data) out.push({ path: f.path, data: f.data });
    }
    return out;
  }

  // ---- mutations -------------------------------------------------------------

  setText(path: string, text: string) {
    const f = this.files.get(path);
    if (f && f.kind === 'text' && f.text === text) return;
    this.files.set(path, { path, kind: 'text', text, updatedAt: Date.now() });
    this.touch(path);
    this.emit(f ? 'content' : 'tree', path);
  }

  writeFile(path: string, content: string | Uint8Array): string {
    const p = normalisePath(path);
    if (!p) throw new Error(`Invalid file name: ${path}`);
    const existed = this.files.has(p);
    if (typeof content === 'string') this.files.set(p, { path: p, kind: 'text', text: content, updatedAt: Date.now() });
    else if (isTextPath(p) && !looksBinary(content)) {
      this.files.set(p, { path: p, kind: 'text', text: new TextDecoder().decode(content), updatedAt: Date.now() });
    } else this.files.set(p, { path: p, kind: 'binary', data: content, updatedAt: Date.now() });
    this.removeKeep(dirname(p));
    this.touch(p);
    this.emit(existed ? 'content' : 'tree', p);
    return p;
  }

  /** Record a file the server already wrote (e.g. the compiled PDF), without writing it back. */
  putClean(path: string, data: Uint8Array) {
    const existed = this.files.has(path);
    this.files.set(path, { path, kind: 'binary', data, updatedAt: Date.now() });
    this.removeKeep(dirname(path));
    if (!existed) this.emit('tree', path);
  }

  createFolder(path: string): string {
    const p = normalisePath(path);
    if (!p) throw new Error(`Invalid folder name: ${path}`);
    if (this.files.has(p)) throw new Error(`A file named "${p}" already exists`);
    if (!this.folders().includes(p)) {
      this.addKeep(p);
      this.enqueue(() => server.makeDir(p));
      this.emit('tree');
    }
    return p;
  }

  private addKeep(dir: string) {
    const keep = `${dir}/${KEEP}`;
    this.files.set(keep, { path: keep, kind: 'text', text: '', updatedAt: Date.now() });
  }

  private removeKeep(dir: string) {
    if (dir) this.files.delete(`${dir}/${KEEP}`);
  }

  /** Delete a file, or a folder and everything below it. Returns removed paths. */
  delete(path: string): string[] {
    const removed = [...this.files.keys()].filter((p) => p === path || p.startsWith(path + '/'));
    for (const p of removed) {
      this.versions.delete(p);
      this.files.delete(p);
      this.dirty.delete(p);
      this.markChanged(p);
    }
    this.enqueue(() => server.deletePath(path));
    // The parent folder still exists on disk; keep showing it.
    const parent = dirname(path);
    if (parent && ![...this.files.keys()].some((p) => p.startsWith(parent + '/'))) this.addKeep(parent);
    this.project.updatedAt = Date.now();
    this.emit('tree');
    return removed.filter((p) => basename(p) !== KEEP);
  }

  /** Rename/move a file or folder. Returns [from, to] pairs of files moved. */
  rename(from: string, to: string): [string, string][] {
    const target = normalisePath(to);
    if (!target) throw new Error(`Invalid name: ${to}`);
    if (target === from) return [];
    if (this.files.has(target) || this.folders().includes(target)) throw new Error(`"${target}" already exists`);
    if (target.startsWith(from + '/')) throw new Error('Cannot move a folder into itself');
    const moves: [string, string][] = [];
    for (const p of [...this.files.keys()]) {
      if (p === from || p.startsWith(from + '/')) moves.push([p, target + p.slice(from.length)]);
    }
    if (!moves.length) throw new Error(`"${from}" does not exist`);
    // Pending writes land on the old path first (a file created a moment ago
    // may not be on disk yet), then the move carries everything over.
    this.queueWrites((p) => p === from || p.startsWith(from + '/'));
    this.enqueue(() => server.movePath(from, target));
    for (const [a, b] of moves) {
      const f = this.files.get(a)!;
      this.markChanged(a);
      this.markChanged(b);
      const version = this.versions.get(a);
      if (version) version.path = b;
      this.versions.delete(a);
      if (isTex(b) && f.text !== undefined) {
        this.versions.set(b, version ?? { path: b, raw: f.text });
      } else if (version) {
        // A pending write must finish on the old path even when changing extension.
        this.versions.set(b, version);
        this.enqueue(async () => { if (this.versions.get(b) === version) this.versions.delete(b); });
      }
      this.files.delete(a);
      this.files.set(b, { ...f, path: b, updatedAt: Date.now() });
    }
    this.removeKeep(dirname(target));
    const parent = dirname(from);
    if (parent && ![...this.files.keys()].some((p) => p.startsWith(parent + '/'))) this.addKeep(parent);
    if (this.project.mainFile === from || this.project.mainFile.startsWith(from + '/')) {
      this.project.mainFile = target + this.project.mainFile.slice(from.length);
      writeLocalMeta(this.project);
    }
    this.scheduleSave();
    this.emit('tree');
    return moves.filter(([a]) => basename(a) !== KEEP);
  }

  /**
   * Re-read the folder after something other than the editor changed it (a
   * pull, a discard, a branch switch). Only what differs is updated, and
   * nothing is written back. Call flush() first. Files changed in the editor
   * while the folder was being read are not overwritten: an edited text is
   * merged with the new disk version. Overlapping TeX edits pause for review.
   * Files created or deleted meanwhile stay so.
   * Returns the paths whose content changed or that appeared or disappeared.
   */
  async refresh(): Promise<string[]> {
    const since = this.seq;
    const before = new Map<string, string>();
    for (const f of this.files.values()) if (f.kind === 'text' && f.text !== undefined) before.set(f.path, f.text);
    const opened = await server.openProject(this.project.id);
    const changedSince = (p: string) => (this.changedAt.get(p) ?? 0) > since;
    const now = Date.now();
    const next = new Map<string, MemFile>();
    for (const f of opened.files) {
      if (f.omitted) next.set(f.path, { path: f.path, kind: 'binary', omitted: true, updatedAt: now });
      else if (f.text !== undefined) next.set(f.path, { path: f.path, kind: 'text', text: f.text, updatedAt: now });
      else next.set(f.path, { path: f.path, kind: 'binary', data: base64ToBytes(f.base64 ?? ''), updatedAt: now });
    }
    for (const dir of opened.folders) {
      if (![...next.keys()].some((p) => p.startsWith(dir + '/'))) next.set(`${dir}/${KEEP}`, { path: `${dir}/${KEEP}`, kind: 'text', text: '', updatedAt: now });
    }
    const changed: string[] = [];
    let treeChanged = false;
    for (const p of [...this.files.keys()]) {
      if (this.versions.get(p)?.paused || this.dirty.has(p)) continue;
      if (!next.has(p) && !changedSince(p)) {
        this.versions.delete(p);
        this.files.delete(p);
        this.dirty.delete(p);
        treeChanged = true;
        if (basename(p) !== KEEP) changed.push(p);
      }
    }
    for (const [p, f] of next) {
      const old = this.files.get(p);
      if (this.versions.get(p)?.paused || (this.dirty.has(p) && !changedSince(p))) continue;
      if (old || !changedSince(p)) {
        if (isTex(p) && f.text !== undefined) this.versions.set(p, { path: p, raw: f.text });
        else this.versions.delete(p);
      }
      if (changedSince(p)) {
        // Deleted here meanwhile: stays deleted. Edited here meanwhile: merge with the disk.
        if (old?.kind === 'text' && f.kind === 'text' && old.text !== f.text) {
          const version = this.versions.get(p);
          const base = before.get(p) ?? '';
          const result = version
            ? mergeTex(normal(base), normal(f.text ?? ''), normal(old.text ?? ''))
            : mergeText(base, f.text ?? '', old.text ?? '');
          if (result.clash && version) {
            this.pauseTex(version, 'The same lines changed during refresh.', version.raw);
            continue;
          }
          const merged = result.text;
          if (merged !== old.text) {
            this.files.set(p, { ...old, text: merged, updatedAt: now });
            changed.push(p);
          }
          if (merged !== f.text) {
            this.dirty.add(p);
            this.scheduleSave();
          }
        }
        continue;
      }
      if (!old) treeChanged = true;
      else if (old.kind === f.kind && old.text === f.text && sameBytes(old.data, f.data) && !!old.omitted === !!f.omitted) continue;
      this.files.set(p, f);
      this.dirty.delete(p);
      if (basename(p) !== KEEP) changed.push(p);
    }
    if (treeChanged) this.emit('tree');
    else if (changed.length) this.emit('content');
    return changed;
  }

  updateMeta(patch: Partial<ProjectMeta>) {
    Object.assign(this.project, patch, { updatedAt: Date.now() });
    writeLocalMeta(this.project);
    this.emit('meta');
  }
}

function sameBytes(a?: Uint8Array, b?: Uint8Array) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Binary sniffing: NUL bytes in the first 8 KB mean "not text". */
export function looksBinary(data: Uint8Array): boolean {
  const n = Math.min(data.length, 8192);
  for (let i = 0; i < n; i++) if (data[i] === 0) return true;
  return false;
}

/** Pick the most plausible root document: the one with \documentclass, preferring main.tex. */
export function guessMainFile(files: { path: string; text?: string }[]): string | null {
  const roots = files.filter((f) => f.path.endsWith('.tex') && f.text && /\\documentclass/.test(f.text));
  if (!roots.length) return files.find((f) => f.path.endsWith('.tex'))?.path ?? null;
  const pref = roots.find((f) => /(^|\/)main\.tex$/.test(f.path)) ?? roots.find((f) => !f.path.includes('/'));
  return (pref ?? roots[0]).path;
}

/** fontspec/unicode-math/polyglossia ⇒ XeLaTeX; otherwise pdfLaTeX. */
export function detectEngine(main: string): TexEngine {
  return /\\usepackage(\[[^\]]*\])?\{(fontspec|unicode-math|polyglossia|xeCJK)\}/.test(main) ? 'xetex' : 'pdftex';
}
