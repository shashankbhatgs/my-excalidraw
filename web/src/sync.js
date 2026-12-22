// Keeps one open drawing in step with the server.
//
// `mirror` is what we know the server has. Everything follows from comparing it with
// the canvas: anything newer here gets sent, anything newer there gets applied. That is
// also why reconnecting needs no special case: refresh the mirror and compare again.
//
// No browser UI in here, so tests can run it in Node with a fake editor.
import { randomNonce, wins } from '../../shared/merge.js';

const TICK_MS = 50;
const PING_MS = 10_000;
const RETRY_MS = [500, 1000, 2000, 5000];

const keyOf = (el) => `${el.version}:${el.versionNonce}`;
const byId = (els) => new Map(els.map((el) => [el.id, el]));

export class SyncEngine {
  // connect()           opens a WebSocket
  // store               keeps unsent work on this device (see store.js)
  // files               { upload(file), download(id) }
  // on                  { ready(elements, files), status(text), name(text), gone(), login() }
  constructor({ connect, store, files, on, canSend = () => true }) {
    Object.assign(this, { connect, store, files, on, canSend });
    this.editor = null; // { getElements(), editingIds(), getFiles(), apply(elements), addFiles(files) }
    this.mirror = new Map();
    this.online = false;
    this.inflight = null;
    this.seen = new Map(); // what the canvas held last time we looked
    this.extra = new Map(); // deletions of elements that are no longer on the canvas at all
    this.persisted = new Map(); // unsent work saved on this device: id -> "version:nonce"
    this.persistedFiles = new Set();
    this.applied = new Set();
    this.serverFiles = new Set();
    this.busyFiles = new Set();
    this.retries = 0;
    this.seq = 0;
    this.storageFailed = false;
  }

  async start() {
    try {
      this.saved = await this.store.load();
    } catch {
      this.saved = { elements: [], files: [] };
      this.storageFailed = true;
    }
    for (const el of this.saved.elements) this.persisted.set(el.id, keyOf(el));
    for (const f of this.saved.files) this.persistedFiles.add(f.id);
    if (!this.stopped) this.#open();
  }

  setEditor(editor) {
    this.editor = editor;
    this.changed();
  }

  // Call after any change on the canvas or from the server.
  changed(ms = TICK_MS) {
    if (!this.timer && !this.stopped) this.timer = setTimeout(() => this.tick(), ms);
  }

  // Device woke up or the network came back: check right away instead of waiting.
  wake() {
    if (this.stopped || !this.saved) return;
    if (!this.online) {
      this.retries = 0;
      return this.#open();
    }
    this.#send({ t: 'ping' });
    this.#expectMessageWithin(4000);
  }

  stop() {
    this.tick();
    this.stopped = true;
    clearTimeout(this.timer);
    this.#disconnect();
  }

  tick() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.editor || this.stopped) return;

    let canvas = this.#readCanvas();
    const editing = this.editor.editingIds();

    // Server -> canvas
    const incoming = [];
    for (const remote of this.mirror.values()) {
      const local = canvas.get(remote.id) ?? this.extra.get(remote.id);
      if (local ? !wins(remote, local) : remote.isDeleted) continue;
      if (editing.has(remote.id)) continue; // never yank away what is being drawn; retried later
      const once = `${remote.id}:${keyOf(remote)}`;
      if (this.applied.has(once)) continue; // the editor refused it (e.g. zero-size), don't loop
      this.applied.add(once);
      this.extra.delete(remote.id);
      incoming.push(remote);
    }
    if (incoming.length) {
      this.editor.apply(incoming);
      canvas = this.#readCanvas();
    }

    // Canvas -> server
    const pending = [];
    for (const el of canvas.values()) {
      const known = this.mirror.get(el.id);
      if (wins(el, known) && (known || el.isDeleted || this.canSend(el))) pending.push(el);
    }
    for (const el of this.extra.values()) {
      if (!canvas.has(el.id) && wins(el, this.mirror.get(el.id))) pending.push(el);
    }

    this.#persist(pending);
    if (this.online && !this.inflight && pending.length) {
      const elements = JSON.parse(JSON.stringify(pending)); // Excalidraw edits its objects in place
      this.inflight = { seq: ++this.seq, elements };
      this.#send({ t: 'push', seq: this.seq, elements, cameBack: this.cameBack });
    }
    this.cameBack = false;

    const filesLeft = this.#syncFiles(canvas);
    this.#status(pending.length > 0 || filesLeft);
  }

  // Opening a .excalidraw file swaps the whole canvas: elements vanish without being marked
  // deleted, or return with an old version number. Turn both into normal, newer edits,
  // otherwise the merge would undo what the user just did.
  #readCanvas() {
    const elements = this.editor.getElements();
    const canvas = byId(elements);
    const newer = (el, prev, change) => ({
      ...el,
      ...change,
      version: Math.max(prev.version, this.mirror.get(el.id)?.version ?? 0) + 1,
      versionNonce: randomNonce(),
    });
    const rewound = [];
    for (const el of elements) {
      const prev = this.seen.get(el.id);
      if (prev && el.version < prev.version) rewound.push(newer(el, prev));
    }
    for (const [id, prev] of this.seen) {
      if (canvas.has(id)) continue;
      this.seen.delete(id);
      if (prev.isDeleted || !(this.mirror.has(id) || this.persisted.has(id))) continue;
      this.extra.set(id, newer(prev, prev, { isDeleted: true }));
    }
    if (rewound.length) {
      this.editor.apply(rewound);
      for (const el of this.editor.getElements()) canvas.set(el.id, el);
    }
    for (const el of canvas.values()) {
      const gone = this.extra.get(el.id);
      if (gone && wins(el, gone)) this.extra.delete(el.id);
      this.seen.set(el.id, el);
    }
    return canvas;
  }

  // Unsent work is written to this device first, and only removed once the server has it.
  #persist(pending) {
    const save = pending.filter((el) => this.persisted.get(el.id) !== keyOf(el));
    for (const el of save) this.persisted.set(el.id, keyOf(el));
    if (save.length) this.#storage(this.store.put(JSON.parse(JSON.stringify(save))));

    const waiting = new Set(pending.map((el) => el.id));
    const settled = [];
    for (const id of this.persisted.keys()) {
      if (waiting.has(id) || !this.mirror.has(id)) continue;
      this.persisted.delete(id);
      settled.push(this.mirror.get(id));
    }
    if (settled.length) this.#storage(this.store.settle(settled));
  }

  #storage(promise) {
    promise.then(
      () => (this.storageFailed = false),
      (err) => {
        console.error('Could not save on this device', err);
        this.storageFailed = true;
        this.persisted.clear(); // try again on the next pass
        this.changed(3000);
      },
    );
  }

  #syncFiles(canvas) {
    const have = this.editor.getFiles();
    let left = false;
    for (const { fileId, isDeleted } of canvas.values()) {
      if (!fileId || isDeleted) continue;
      const onServer = this.serverFiles.has(fileId);
      const file = have[fileId];
      if (file && !onServer) {
        left = true;
        if (!this.persistedFiles.has(fileId)) {
          this.persistedFiles.add(fileId);
          this.#storage(this.store.putFile(file));
        }
        this.#fileJob(fileId, async () => {
          await this.files.upload(file);
          this.serverFiles.add(fileId);
          this.persistedFiles.delete(fileId);
          this.#storage(this.store.removeFile(fileId));
        });
      } else if (!file && onServer) {
        this.#fileJob(fileId, async () => this.editor.addFiles([await this.files.download(fileId)]));
      }
    }
    return left;
  }

  #fileJob(id, job) {
    if (!this.online || this.busyFiles.has(id)) return;
    this.busyFiles.add(id);
    job().then(
      () => {
        this.busyFiles.delete(id);
        this.changed();
      },
      () =>
        setTimeout(() => {
          this.busyFiles.delete(id);
          this.changed();
        }, 3000),
    );
  }

  #status(unsent) {
    const text = this.storageFailed && !this.online ? 'storage-failed' : !this.online ? 'offline' : unsent ? 'saving' : 'synced';
    if (text !== this.lastStatus) this.on.status((this.lastStatus = text));
  }

  // --- connection ---

  #open() {
    this.#disconnect();
    const ws = (this.ws = this.connect());
    ws.onopen = () => this.#expectMessageWithin(60_000);
    ws.onmessage = (event) => this.#receive(JSON.parse(event.data));
    ws.onclose = ws.onerror = () => this.#lost();
    this.#expectMessageWithin(8000);
  }

  #disconnect() {
    clearTimeout(this.watchdog);
    clearTimeout(this.retryTimer);
    clearInterval(this.pinger);
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onclose = null;
      this.ws.onerror = () => {};
      this.ws.close();
      this.ws = null;
    }
    this.online = false;
    this.inflight = null;
  }

  #lost() {
    this.#disconnect();
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => this.#open(), RETRY_MS[Math.min(this.retries++, RETRY_MS.length - 1)]);
    this.#status(true);
    this.changed();
  }

  // A dropped Wi-Fi link often never reports as closed, so silence counts as offline.
  #expectMessageWithin(ms) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.#lost(), ms);
  }

  #send(message) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(message));
  }

  #learn(elements) {
    for (const el of elements) if (wins(el, this.mirror.get(el.id))) this.mirror.set(el.id, el);
  }

  #receive(msg) {
    this.#expectMessageWithin(PING_MS * 2.5);
    switch (msg.t) {
      case 'init':
        this.mirror = byId(msg.elements);
        this.serverFiles = new Set(msg.files);
        this.applied.clear();
        this.online = true;
        this.cameBack = this.persisted.size > 0; // makes the server keep a version before merging
        this.retries = 0;
        this.pinger = setInterval(() => this.#send({ t: 'ping' }), PING_MS);
        this.on.name(msg.name);
        if (!this.isReady) this.#firstLoad();
        this.#status(!!this.editor); // correct "synced" follows from the next tick
        this.tick();
        return;
      case 'update':
        this.#learn(msg.elements);
        break;
      case 'ack':
        if (this.inflight?.seq !== msg.seq) return;
        this.#learn(this.inflight.elements);
        this.#learn(msg.winners);
        this.inflight = null;
        break;
      case 'file':
        this.serverFiles.add(msg.id);
        break;
      case 'deleted':
        this.stopped = true;
        this.#disconnect();
        return this.on.gone();
      case 'login':
        this.stopped = true;
        this.#disconnect();
        return this.on.login();
      default:
        return;
    }
    this.changed();
  }

  // First connection: the server's copy plus anything this device never managed to send.
  #firstLoad() {
    this.isReady = true;
    const start = new Map([...this.mirror].filter(([, el]) => !el.isDeleted));
    for (const el of this.saved.elements) {
      if (!wins(el, this.mirror.get(el.id))) continue;
      this.extra.set(el.id, el);
      if (el.isDeleted) start.delete(el.id);
      else start.set(el.id, el);
    }
    this.on.ready(structuredClone([...start.values()]), this.saved.files);
  }
}
