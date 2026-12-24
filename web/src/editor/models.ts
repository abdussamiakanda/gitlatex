/**
 * Monaco text models for project files. A model is created lazily when a file
 * is opened and kept in sync with the Workspace in both directions.
 */
import { monaco } from './monaco';
import diff from 'fast-diff';
import { editorBridge } from './bridge';
import type { Workspace } from '../state/workspace';
import { languageFor } from '../utils/paths';

const models = new Map<string, monaco.editor.ITextModel>();
let workspace: Workspace | null = null;
let suppress = false;

type ModelListener = (path: string, model: monaco.editor.ITextModel | null) => void;
const listeners = new Set<ModelListener>();

/** Hear about models being created (with the model) and disposed (with null). */
export function watchModels(fn: ModelListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const notify = (path: string, model: monaco.editor.ITextModel | null) => listeners.forEach((l) => l(path, model));

export const uriFor = (path: string) => monaco.Uri.from({ scheme: 'tbfile', path: '/' + path });
export const pathOf = (model: monaco.editor.ITextModel) => model.uri.path.slice(1);

export function bindWorkspace(ws: Workspace | null) {
  disposeAll();
  workspace = ws;
}

export function getModel(path: string): monaco.editor.ITextModel | null {
  const existing = models.get(path);
  if (existing && !existing.isDisposed()) return existing;
  const text = workspace?.getText(path);
  if (text === undefined || !workspace) return null;
  const model = monaco.editor.createModel(text, languageFor(path), uriFor(path));
  model.updateOptions({ tabSize: 2, insertSpaces: true });
  model.onDidChangeContent(() => {
    if (!suppress) workspace?.setText(path, model.getValue());
  });
  models.set(path, model);
  notify(path, model);
  return model;
}

/** Push an external change (pull, restore, quick fix) into an open model, keeping undo history. */
export function syncModel(path: string, fromDisk = false) {
  const model = models.get(path);
  const text = workspace?.getText(path);
  if (!model || model.isDisposed() || text === undefined || model.getValue() === text) return;
  suppress = true;
  try {
    if (fromDisk) applyDiskText(model, text);
    else model.pushEditOperations([], [{ range: model.getFullModelRange(), text }], () => null);
  } finally {
    suppress = false;
  }
}

/** Small edits keep the selection and scroll position when an earlier line changes. */
function applyDiskText(model: monaco.editor.ITextModel, text: string) {
  const edits: monaco.editor.IIdentifiedSingleEditOperation[] = [];
  let at = 0, start = 0, insert = '';
  function flush() {
    if (at === start && !insert) return;
    const a = model.getPositionAt(start), b = model.getPositionAt(at);
    edits.push({ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: insert });
    insert = '';
  }
  for (const [op, chunk] of diff(model.getValue(), text.replace(/\r\n?|\n/g, model.getEOL()))) {
    if (op === diff.EQUAL) {
      flush();
      at += chunk.length;
      start = at;
    } else if (op === diff.DELETE) at += chunk.length;
    else insert += chunk;
  }
  flush();
  if (!edits.length) return;
  const editor = editorBridge.get();
  model.pushStackElement();
  if (editor?.getModel() === model) editor.executeEdits('gitlatex.disk', edits);
  else model.pushEditOperations([], edits, () => null);
  model.pushStackElement();
}

export function syncAllModels() {
  for (const path of [...models.keys()]) {
    if (workspace?.getText(path) === undefined) disposeModel(path);
    else syncModel(path);
  }
}

export function disposeModel(path: string) {
  if (!models.has(path)) return;
  notify(path, null);
  models.get(path)?.dispose();
  models.delete(path);
}

export function disposeAll() {
  for (const p of [...models.keys()]) disposeModel(p);
}

export function openModels() {
  return [...models.entries()];
}
