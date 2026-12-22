// Unsent work, kept in IndexedDB until the server confirms it. One record per element, and
// writes never replace a newer copy, so several tabs can share it safely.
import { wins } from '../../shared/merge.js';

let opening;
const open = () =>
  (opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('my-excalidraw', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('elements');
      req.result.createObjectStore('files');
    };
    req.onsuccess = () => {
      // Safari can drop the connection while in the background; reopen on next use.
      req.result.onclose = () => (opening = null);
      resolve(req.result);
    };
    req.onerror = () => {
      opening = null;
      reject(req.error);
    };
  }));

async function run(mode, work) {
  let db = await open();
  let tx;
  try {
    tx = db.transaction(['elements', 'files'], mode);
  } catch {
    opening = null;
    db = await open();
    tx = db.transaction(['elements', 'files'], mode);
  }
  return new Promise((resolve, reject) => {
    const result = work(tx.objectStore('elements'), tx.objectStore('files'));
    tx.oncomplete = () => resolve(typeof result === 'function' ? result() : undefined);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export function storeFor(drawingId) {
  const all = IDBKeyRange.bound([drawingId], [drawingId, []]);
  return {
    load: () =>
      run('readonly', (elements, files) => {
        const a = elements.getAll(all);
        const b = files.getAll(all);
        return () => ({ elements: a.result, files: b.result });
      }),
    put: (els) =>
      run('readwrite', (elements) => {
        for (const el of els) {
          const key = [drawingId, el.id];
          const req = elements.get(key);
          req.onsuccess = () => wins(el, req.result) && elements.put(el, key);
        }
      }),
    // The server has these: forget our copies, unless ours are newer still.
    settle: (els) =>
      run('readwrite', (elements) => {
        for (const el of els) {
          const key = [drawingId, el.id];
          const req = elements.get(key);
          req.onsuccess = () => {
            const ours = req.result;
            if (ours && !wins(ours, el)) elements.delete(key);
          };
        }
      }),
    putFile: (file) => run('readwrite', (_, files) => void files.put(file, [drawingId, file.id])),
    removeFile: (id) => run('readwrite', (_, files) => void files.delete([drawingId, id])),
    clear: () =>
      run('readwrite', (elements, files) => {
        elements.delete(all);
        files.delete(all);
      }),
  };
}

export async function drawingsWithUnsentWork() {
  const ids = await run('readonly', (elements, files) => {
    const a = elements.getAllKeys();
    const b = files.getAllKeys();
    return () => [...a.result, ...b.result].map(([drawingId]) => drawingId);
  });
  return [...new Set(ids)];
}
