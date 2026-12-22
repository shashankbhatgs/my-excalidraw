import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import WebSocket from 'ws';
import { backupIfDue } from '../server/backup.js';
import { startServer } from './helpers.js';

const el = (id, version, extra) => ({ id, version, versionNonce: 5, isDeleted: false, ...extra });

test('other websites cannot open a sync connection', async (t) => {
  const s = await startServer();
  t.after(() => s.stop());
  await s.login();
  const error = await new Promise((r) => {
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}/ws?drawing=x`, { headers: { Origin: 'http://evil.test', Cookie: s.cookie } });
    ws.on('error', (e) => r(e.message));
  });
  assert.match(error, /403/);
});

test('create, rename, delete; bad input is refused', async (t) => {
  const s = await startServer();
  t.after(() => s.stop());
  await s.login();
  const { data: d } = await s.call('POST', 'drawings', { name: '  Plan  ' });
  assert.equal(d.name, 'Plan');
  await s.call('PATCH', `drawings/${d.id}`, { name: 'New' });
  assert.equal((await s.call('GET', 'drawings')).data[0].name, 'New');
  assert.equal((await s.call('PATCH', `drawings/${d.id}`, { name: ' ' })).status, 400);
  assert.equal((await s.call('POST', `drawings/${d.id}/push`, { elements: [{ id: 1 }] })).status, 400);
  await s.call('PUT', `drawings/${d.id}/files/f1`, { id: 'f1', dataURL: 'data:,x' });
  assert.equal((await s.call('GET', `drawings/${d.id}/files/f1`)).data.dataURL, 'data:,x');
  await s.call('POST', `drawings/${d.id}/push`, { elements: [el('a', 1)] });
  assert.equal((await s.call('DELETE', `drawings/${d.id}`)).status, 200);
  assert.equal((await s.call('GET', `drawings/${d.id}/versions`)).status, 404);
  for (const t of ['elements', 'files', 'versions']) assert.equal(s.db.raw.prepare(`SELECT count(*) n FROM ${t}`).get().n, 0);
  assert.equal((await fetch(`${s.url}/..%2f..%2fpackage.json`)).status, 404);
});

test('versions are taken before changes and can be read and restored', async (t) => {
  const s = await startServer({ snapshotEveryMs: 0 });
  t.after(() => s.stop());
  await s.login();
  const { id } = s.db.createDrawing('v');
  s.db.push(id, [el('a', 1, { x: 1 })]);
  s.db.push(id, [el('a', 9, { x: 2 }), el('b', 1)]);
  const { data: versions } = await s.call('GET', `drawings/${id}/versions`);
  assert.equal(versions.length, 1);
  assert.deepEqual((await s.call('GET', `drawings/${id}/versions/${versions[0].id}`)).data, [el('a', 1, { x: 1 })]);
  assert.equal((await s.call('POST', `drawings/${id}/versions/${versions[0].id}/restore`, {})).status, 200);
  const now = Object.fromEntries(s.db.getElements(id).map((e) => [e.id, e]));
  assert.equal(now.a.x, 1);
  assert.equal(now.a.version, 10);
  assert.equal(now.b.isDeleted, true);
  assert.equal(s.db.listVersions(id).length, 2);
});

test('daily backup: one per day, readable, keeps the newest 30', async (t) => {
  const s = await startServer();
  t.after(() => s.stop());
  const { id } = s.db.createDrawing('b');
  s.db.push(id, [el('a', 1)]);
  const dir = path.join(s.dir, 'backups');
  const file = await backupIfDue(s.db, dir);
  assert.equal(await backupIfDue(s.db, dir), null);
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.equal(copy.prepare('SELECT count(*) n FROM elements').get().n, 1);
  copy.close();
  for (let i = 1; i <= 31; i++) writeFileSync(path.join(dir, `drawings-2020-01-${String(i).padStart(2, '0')}.sqlite`), '');
  writeFileSync(path.join(dir, 'mine.txt'), '');
  const { rmSync } = await import('node:fs');
  rmSync(file);
  await backupIfDue(s.db, dir);
  const names = readdirSync(dir);
  assert.equal(names.filter((n) => n.endsWith('.sqlite')).length, 30);
  assert.ok(names.includes(path.basename(file)) && names.includes('mine.txt'));
});

// Last, because the lockout it triggers applies to this whole process.
test('login is required, wrong passwords are refused and then slowed down', async (t) => {
  const s = await startServer();
  t.after(() => s.stop());
  assert.equal((await s.call('GET', 'drawings')).status, 401);
  const refused = await new Promise((r) => {
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}/ws?drawing=x`, { headers: { Origin: s.url } });
    ws.on('message', (d) => r(JSON.parse(d).t));
  });
  assert.equal(refused, 'login');
  await s.login();
  assert.equal((await s.call('GET', 'drawings')).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', 'login', { password: 'no' })).status, 401);
  assert.equal((await s.call('POST', 'login', { password: 'no' })).status, 429);
  await s.call('POST', 'logout', {});
  assert.equal((await s.call('GET', 'drawings')).status, 401);
});
