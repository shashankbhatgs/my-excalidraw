// Stress test: several devices edit one drawing at random, dropping offline, reloading and
// coming back. At the end every device and the server must agree and no work may be missing.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import WebSocket from 'ws';
import { randomNonce, wins } from '../shared/merge.js';
import { SyncEngine } from '../web/src/sync.js';
import { sleep, startServer, until } from './helpers.js';

function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// Same rules as store.js, in memory.
function memoryStore() {
  const elements = new Map();
  const files = new Map();
  return {
    elements,
    load: async () => ({ elements: structuredClone([...elements.values()]), files: [...files.values()] }),
    put: async (els) => { for (const el of els) if (wins(el, elements.get(el.id))) elements.set(el.id, el); },
    settle: async (els) => {
      for (const el of els) if (elements.has(el.id) && !wins(elements.get(el.id), el)) elements.delete(el.id);
    },
    putFile: async (f) => void files.set(f.id, f),
    removeFile: async (id) => void files.delete(id),
  };
}

class Device {
  constructor(server, drawingId, name) {
    Object.assign(this, { server, drawingId, name, store: memoryStore(), network: true, count: 0, editing: new Set() });
    this.load();
  }
  load() {
    this.scene = null;
    this.engine = new SyncEngine({
      connect: () => {
        const port = this.network ? this.server.port : 1; // port 1: nothing listens there
        return (this.socket = new WebSocket(`ws://127.0.0.1:${port}/ws?drawing=${this.drawingId}`, {
          headers: { Cookie: this.server.cookie, Origin: `http://127.0.0.1:${port}` },
        }));
      },
      store: this.store,
      files: {},
      on: {
        status: (s) => (this.status = s), name() {}, gone: () => (this.gone = true), login() {},
        ready: (elements) => {
          this.scene = elements;
          this.engine.setEditor({
            getElements: () => this.scene,
            editingIds: () => this.editing,
            getFiles: () => ({}),
            apply: (incoming) => {
              const map = new Map(this.scene.map((el) => [el.id, el]));
              for (const el of structuredClone(incoming)) if (!this.editing.has(el.id) && wins(el, map.get(el.id))) map.set(el.id, el);
              this.scene = [...map.values()];
              this.engine.changed();
            },
          });
        },
      },
    });
    this.engine.start();
  }
  reload() { this.engine.stop(); this.load(); }
  crash() { // the tab is killed: no goodbye, only what was already stored survives
    this.engine.stopped = true;
    this.socket.terminate();
    this.engine.stop();
    this.load();
  }
  offline() { this.network = false; this.socket.terminate(); }
  back() { this.network = true; this.engine.wake(); }
  live() { return (this.scene ?? []).filter((el) => !el.isDeleted); }
  add() {
    const el = { id: `${this.name}${this.count++}`, x: 0, version: 1, versionNonce: randomNonce(), isDeleted: false };
    this.scene = [...this.scene, el];
    this.engine.changed();
    return el;
  }
  edit(el, change) { // in place, as Excalidraw does
    Object.assign(el, change, { version: el.version + 1, versionNonce: randomNonce() });
    this.engine.changed();
  }
}

const view = (els) => els.filter((el) => !el.isDeleted).map((el) => `${el.id}@${el.version}:${el.versionNonce}:${el.x}`).sort().join(' ');
const settle = (server, id, devices) =>
  until(() => {
    const truth = view(server.db.getElements(id));
    return devices.every((d) => d.status === 'synced' && d.store.elements.size === 0 && view(d.scene) === truth);
  }, 'all devices to agree');

async function setup(t, n) {
  const server = await startServer();
  await server.login();
  const { id } = server.db.createDrawing('t');
  const devices = Array.from({ length: n }, (_, i) => new Device(server, id, 'ABCDE'[i]));
  t.after(async () => {
    for (const d of devices) d.engine.stop();
    await server.stop();
  });
  await until(() => devices.every((d) => d.status === 'synced'), 'connect');
  return { server, id, devices };
}

describe('random edits, drops, reloads and crashes', { concurrency: 6 }, () => {
  for (let seed = 1; seed <= 24; seed++) test(`seed ${seed}`, async (t) => {
    const rnd = random(seed);
    const { server, id, devices } = await setup(t, 2 + (seed % 3));
    const deleted = new Set();
    const created = new Set();
    for (let step = 0; step < 250; step++) {
      const d = devices[Math.floor(rnd() * devices.length)];
      const dice = rnd();
      if (dice < 0.04) d.offline();
      else if (dice < 0.1) { if (!d.network) d.back(); }
      else if (dice < 0.115) d.reload();
      else if (dice < 0.13) { await sleep(80); d.crash(); } // give the 50 ms save a chance
      else if (!d.scene) await sleep(10);
      else {
        const live = d.live();
        const el = live[Math.floor(rnd() * live.length)];
        if (!el || dice < 0.45) created.add(d.add().id);
        else if (dice < 0.9) d.edit(el, { x: Math.floor(rnd() * 1000) });
        else { deleted.add(el.id); d.edit(el, { isDeleted: true }); }
      }
      if (rnd() < 0.3) await sleep(rnd() * 25);
    }
    for (const d of devices) d.back();
    await settle(server, id, devices);
    const have = new Set(server.db.getElements(id).filter((el) => !el.isDeleted).map((el) => el.id));
    for (const elId of created) if (!deleted.has(elId)) assert.ok(have.has(elId), `${elId} was lost`);
  });
});

test('both edit the same element offline: the one with more edits wins everywhere', async (t) => {
  const { server, id, devices: [a, b] } = await setup(t, 2);
  a.add();
  await settle(server, id, [a, b]);
  a.offline(); b.offline();
  a.edit(a.live()[0], { x: 1 });
  b.edit(b.live()[0], { x: 5 }); b.edit(b.live()[0], { x: 6 });
  b.back(); await until(() => b.status === 'synced', 'b back');
  a.back(); await settle(server, id, [a, b]);
  assert.equal(a.live()[0].x, 6);
  assert.ok(server.db.listVersions(id).length >= 1, 'a version is kept before offline work is merged');
});

test('an element being drawn is not replaced until the user lets go', async (t) => {
  const { server, id, devices: [a, b] } = await setup(t, 2);
  a.add();
  await settle(server, id, [a, b]);
  a.editing.add('A0');
  a.edit(a.live()[0], { x: 1 });
  for (let i = 0; i < 5; i++) b.edit(b.live()[0], { x: 100 + i });
  await sleep(300);
  assert.equal(a.live()[0].x, 1);
  a.editing.clear(); a.engine.changed();
  await settle(server, id, [a, b]);
  assert.equal(a.live()[0].x, 104);
});

test('replacing the whole canvas (opening a file) syncs as a replacement', async (t) => {
  const { server, id, devices: [a, b] } = await setup(t, 2);
  a.add(); a.add();
  await settle(server, id, [a, b]);
  const old = structuredClone(a.live()[1]);
  a.edit(a.live()[1], { x: 50 }); a.edit(a.live()[1], { x: 60 });
  await settle(server, id, [a, b]);
  a.scene = [old, { id: 'fromFile', x: 9, version: 1, versionNonce: 1, isDeleted: false }];
  a.engine.changed();
  await until(() => b.live().some((el) => el.id === 'fromFile'), 'file content on b');
  await settle(server, id, [a, b]);
  assert.deepEqual(b.live().map((el) => [el.id, el.x]).sort(), [['A1', 0], ['fromFile', 9]]);
});

test('restoring a version reaches every device; a deleted drawing stops syncing', async (t) => {
  const { server, id, devices: [a, b] } = await setup(t, 2);
  a.add(); a.edit(a.live()[0], { x: 7 });
  await settle(server, id, [a, b]);
  a.offline(); a.edit(a.live()[0], { x: 8 }); a.add(); await sleep(100); a.back();
  await settle(server, id, [a, b]);
  const [version] = server.db.listVersions(id);
  await server.call('POST', `drawings/${id}/versions/${version.id}/restore`, {});
  await until(() => [a, b].every((d) => d.live().length === 1 && d.live()[0].x === 7), 'restored state');
  await settle(server, id, [a, b]);
  await server.call('DELETE', `drawings/${id}`);
  await until(() => a.gone && b.gone, 'both told');
});
