import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { wins, randomNonce } from '../shared/merge.js';

export function openDb(file, { snapshotEveryMs = 10 * 60_000 } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS drawings (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS elements (
      drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
      id TEXT NOT NULL, version INTEGER NOT NULL, nonce INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (drawing_id, id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS files (
      drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
      id TEXT NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (drawing_id, id)
    );
    CREATE TABLE IF NOT EXISTS versions (
      id INTEGER PRIMARY KEY,
      drawing_id TEXT NOT NULL REFERENCES drawings(id) ON DELETE CASCADE,
      rev INTEGER NOT NULL, state_at INTEGER NOT NULL, taken_at INTEGER NOT NULL, data BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS versions_by_drawing ON versions (drawing_id, id);
  `);

  const cache = new Map();
  const q = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const getDrawing = (id) => q('SELECT * FROM drawings WHERE id = ?').get(id);
  const getElement = (drawingId, id) => {
    const row = q('SELECT json FROM elements WHERE drawing_id = ? AND id = ?').get(drawingId, id);
    return row && JSON.parse(row.json);
  };
  const getElements = (drawingId) =>
    q('SELECT json FROM elements WHERE drawing_id = ?').all(drawingId).map((r) => JSON.parse(r.json));

  // Save the current state as an older version, before it gets changed.
  function snapshot(drawing, force) {
    const last = q('SELECT rev, taken_at FROM versions WHERE drawing_id = ? ORDER BY id DESC LIMIT 1').get(drawing.id);
    if (last?.rev === drawing.rev) return;
    if (!force && Date.now() - (last?.taken_at ?? drawing.created_at) < snapshotEveryMs) return;
    const live = getElements(drawing.id).filter((el) => !el.isDeleted);
    if (!last && !live.length) return;
    q('INSERT INTO versions (drawing_id, rev, state_at, taken_at, data) VALUES (?, ?, ?, ?, ?)').run(
      drawing.id, drawing.rev, drawing.updated_at, Date.now(), gzipSync(JSON.stringify(live)),
    );
  }

  function write(drawing, elements) {
    for (const el of elements) {
      q(`INSERT INTO elements (drawing_id, id, version, nonce, json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (drawing_id, id) DO UPDATE SET version = excluded.version, nonce = excluded.nonce, json = excluded.json`)
        .run(drawing.id, el.id, el.version, el.versionNonce, JSON.stringify(el));
    }
    q('UPDATE drawings SET rev = rev + 1, updated_at = ? WHERE id = ?').run(Date.now(), drawing.id);
  }

  return {
    raw: db,
    q,
    getDrawing,
    getElements,

    listDrawings: () => q('SELECT id, name, created_at, updated_at FROM drawings ORDER BY updated_at DESC').all(),
    createDrawing(name) {
      const id = randomUUID();
      q('INSERT INTO drawings (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, name, Date.now(), Date.now());
      return getDrawing(id);
    },
    renameDrawing: (id, name) => q('UPDATE drawings SET name = ? WHERE id = ?').run(name, id).changes > 0,
    deleteDrawing: (id) => q('DELETE FROM drawings WHERE id = ?').run(id).changes > 0,

    // Merge changes from a device. `accepted` goes to the other devices; `winners` are
    // the server's newer copies of anything the sender lost, and go back to the sender.
    push: (drawingId, incoming, { cameBack = false } = {}) => tx(() => {
      const drawing = getDrawing(drawingId);
      if (!drawing) return null;
      const best = new Map();
      for (const el of incoming) if (wins(el, best.get(el.id))) best.set(el.id, el);
      const accepted = [];
      const winners = [];
      for (const el of best.values()) {
        const current = getElement(drawingId, el.id);
        if (wins(el, current)) accepted.push(el);
        else if (wins(current, el)) winners.push(current);
      }
      if (accepted.length) {
        snapshot(drawing, cameBack);
        write(drawing, accepted);
      }
      return { accepted, winners };
    }),

    listFileIds: (drawingId) => q('SELECT id FROM files WHERE drawing_id = ?').all(drawingId).map((r) => r.id),
    getFile: (drawingId, id) => q('SELECT json FROM files WHERE drawing_id = ? AND id = ?').get(drawingId, id)?.json,
    putFile: (drawingId, file) =>
      q('INSERT OR IGNORE INTO files (drawing_id, id, json) VALUES (?, ?, ?)').run(drawingId, file.id, JSON.stringify(file)),

    listVersions: (drawingId) =>
      q('SELECT id, state_at FROM versions WHERE drawing_id = ? ORDER BY id DESC').all(drawingId),
    getVersion(drawingId, id) {
      const row = q('SELECT data FROM versions WHERE drawing_id = ? AND id = ?').get(drawingId, id);
      return row && JSON.parse(gunzipSync(row.data));
    },
    // Restoring is an ordinary edit: old elements come back with a higher version number,
    // so they win on every device. The state being replaced is kept as a version too.
    restoreVersion(drawingId, versionId) {
      const old = this.getVersion(drawingId, versionId);
      if (!old) return null;
      return tx(() => {
        const drawing = getDrawing(drawingId);
        const current = new Map(getElements(drawingId).map((el) => [el.id, el]));
        const changes = [];
        for (const el of old) {
          const cur = current.get(el.id);
          current.delete(el.id);
          if (cur && cur.version === el.version && cur.versionNonce === el.versionNonce) continue;
          changes.push({ ...el, version: Math.max(el.version, cur?.version ?? 0) + 1, versionNonce: randomNonce() });
        }
        for (const el of current.values()) {
          if (!el.isDeleted) changes.push({ ...el, isDeleted: true, version: el.version + 1, versionNonce: randomNonce() });
        }
        if (changes.length) {
          snapshot(drawing, true);
          write(drawing, changes);
        }
        return changes;
      });
    },

    close: () => db.close(),
  };
}
