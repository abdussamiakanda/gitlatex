/** Follow external edits without reloading the project or recreating the open editor. */
import { syncModel } from '../editor/models';
import { downloadText } from '../storage/local-disk';
import { dismissToast, getState, openDialog, toast, useStore } from './store';
import type { Workspace } from './workspace';

export function watchDisk(ws: Workspace) {
  let stopped = false, reading = false, again = false;
  let failedPath: string | null = null;
  const warnings = new Map<string, number>();
  const draftKey = (path: string) => JSON.stringify(['gitlatex.draft', ws.project.id, path]);
  const download = (path: string, text: string) => downloadText(path.replace(/\.tex$/i, '.draft.tex'), text);
  for (const path of ws.paths()) {
    let draft: string | null;
    try { draft = sessionStorage.getItem(draftKey(path)); } catch { continue; }
    if (draft != null && draft !== ws.getText(path)) {
      toast({ kind: 'warning', title: 'Unsaved draft of ' + path, timeout: 0,
        action: { label: 'Download draft', run: () => download(path, draft) } });
    }
  }
  ws.onDiskEdit = (path) => syncModel(path, true);
  ws.onResumed = (path) => {
    try { sessionStorage.removeItem(draftKey(path)); } catch { /* storage disabled */ }
    const id = warnings.get(path);
    if (id !== undefined) dismissToast(id);
    warnings.delete(path);
  };
  ws.onPaused = (path, message, disk) => {
    const text = () => ws.getText(path) ?? '';
    try { sessionStorage.setItem(draftKey(path), text()); } catch { /* download is still available */ }
    const id = warnings.get(path);
    if (id !== undefined) dismissToast(id);
    const action = disk === null
      ? { label: 'Download draft', run: () => download(path, text()) }
      : { label: 'Compare versions', run() {
          const local = text();
          const resolve = (result: string | null) => {
            if (stopped || !ws.resolveTex(path, disk, local, result)) {
              if (result != null && result !== local) download(path, result);
              toast({ kind: 'warning', title: 'The draft changed. Compare the versions again.' });
            } else if (result === null) download(path, local);
          };
          openDialog({ type: 'diff', title: 'Compare versions of ' + path, path,
            original: disk, modified: local, onRestore: () => resolve(null), onSaveResult: resolve,
            onCancel: () => {
              if (!stopped && warnings.has(path)) ws.onPaused?.(path, message, disk);
            } });
        } };
    warnings.set(path, toast({ kind: 'warning', title: 'Saving paused for ' + path, message, timeout: 0, action }));
  };

  async function poll(force = false) {
    const { activePath, collab } = getState();
    if (stopped || !activePath || collab || document.hidden) return;
    if (reading) { again ||= force; return; }
    reading = true;
    try {
      await ws.refreshTex(activePath, force);
      failedPath = null;
    } catch (error) {
      if (!stopped && failedPath !== activePath && getState().activePath === activePath) {
        toast({ kind: 'warning', title: 'Could not refresh ' + activePath, message: String(error) });
        failedPath = activePath;
      }
    } finally {
      reading = false;
      if (again) { again = false; void poll(true); }
    }
  }
  const check = () => void poll(true);
  const timer = setInterval(() => void poll(), 1500);
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  const unsubscribe = useStore.subscribe((s, prev) => {
    if (s.activePath !== prev.activePath || s.epoch !== prev.epoch) check();
  });
  return () => {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener('focus', check);
    document.removeEventListener('visibilitychange', check);
    unsubscribe();
    ws.onDiskEdit = ws.onPaused = ws.onResumed = undefined;
    for (const id of warnings.values()) dismissToast(id);
  };
}
