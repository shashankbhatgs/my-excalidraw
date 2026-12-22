import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { setPassword } from '../server/auth.js';
import { openDb } from '../server/db.js';

export const PASSWORD = 'test-only-password';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(40);
  }
}

// A real server on a throwaway database.
export async function startServer(options) {
  const dir = mkdtempSync(path.join(tmpdir(), 'my-excalidraw-test-'));
  const db = openDb(path.join(dir, 'test.sqlite'), options);
  setPassword(db, PASSWORD);
  const app = createApp(db);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const url = `http://127.0.0.1:${port}`;
  let cookie;
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(`${url}/api/${p}`, {
      method, body: body && JSON.stringify(body),
      headers: { ...(body && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }), ...headers },
    });
    return { status: res.status, headers: res.headers, data: await res.json() };
  };
  return {
    dir, db, port, url, call,
    get cookie() { return cookie; },
    async login() {
      const res = await call('POST', 'login', { password: PASSWORD });
      cookie = res.headers.get('set-cookie').split(';')[0];
    },
    async stop() {
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// A network cable we can pull. 'cut' closes connections; 'silent' just stops passing data.
export async function startLink(targetPort) {
  const pairs = new Set();
  let mode = 'up';
  const server = net.createServer((a) => {
    if (mode === 'cut') return a.destroy();
    const b = net.connect(targetPort, '127.0.0.1');
    const pair = { a, b };
    pairs.add(pair);
    for (const [from, to] of [[a, b], [b, a]]) {
      from.on('data', (d) => mode === 'up' && !pair.dead && to.write(d));
      from.on('error', () => {});
      from.on('close', () => { to.destroy(); pairs.delete(pair); });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    down(how = 'cut') {
      mode = how;
      for (const p of pairs) {
        p.dead = true;
        if (how === 'cut') p.a.destroy();
      }
    },
    up() { mode = 'up'; },
    stop() { for (const p of pairs) p.a.destroy(); server.close(); },
  };
}
