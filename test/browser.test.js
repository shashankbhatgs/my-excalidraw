// Two real Chrome windows editing one drawing through the real app: a laptop with a mouse and
// an iPad-sized touch screen with a pen. Run `npm run build` first.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { PASSWORD, sleep, startLink, startServer, until } from './helpers.js';

const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const server = await startServer({ snapshotEveryMs: 4000 });
// A made-up host name over plain http, because that is what the iPad gets: browsers switch
// off some features there that work on localhost.
const browser = await chromium.launch({ channel: 'chrome', args: ['--host-resolver-rules=MAP home.test 127.0.0.1'] });
const problems = [];

async function openWindow(name, options) {
  const link = await startLink(server.port);
  const url = link.url.replace('127.0.0.1', 'home.test');
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const w = { name, link, url, context, page, answer: '' };
  w.watch = (p) => {
    p.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    p.on('request', (r) => !/^(http:\/\/home\.test|data:|blob:)/.test(r.url()) && problems.push(`${name} contacted ${r.url()}`));
    p.on('dialog', (d) => d.accept(w.answer));
  };
  w.watch(page);
  return w;
}

// Reads the live canvas out of Excalidraw.
const inApp = (w, fn, arg) =>
  w.page.evaluate(([code, a]) => {
    const node = document.querySelector('.excalidraw');
    let fiber = node && node[Object.keys(node).find((k) => k.startsWith('__reactFiber'))];
    while (fiber && !fiber.stateNode?.scene) fiber = fiber.return;
    return fiber ? new Function('app', 'arg', `return (${code})(app, arg)`)(fiber.stateNode, a) : null;
  }, [fn.toString(), arg]);
const canvas = (w) =>
  inApp(w, (app) => app.scene.getNonDeletedElements().map((e) => ({ id: e.id, type: e.type, x: Math.round(e.x), v: e.version, n: e.versionNonce, i: e.index, text: e.text })));
const status = (w) => w.page.locator('.status').textContent();
const same = (list) => JSON.stringify([...(list ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1)));
const agree = (count, what) =>
  until(async () => {
    const [x, y] = [await canvas(A), await canvas(B)];
    const saved = server.db.getElements(id).filter((e) => !e.isDeleted && e.id !== '__settings');
    return x?.length === count && saved.length === count && same(x) === same(y)
      && saved.every((s) => x.some((e) => e.id === s.id && e.v === s.version && e.n === s.versionNonce))
      && (await status(A)) === 'Saved' && (await status(B)) === 'Saved';
  }, what).catch(async (err) => {
    console.log(await status(A), await canvas(A), '\n', await status(B), await canvas(B));
    throw err;
  });

async function drag(w, x1, y1, x2, y2) {
  const m = w.page.mouse;
  await m.move(x1, y1); await m.down(); await m.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 4 }); await m.move(x2, y2, { steps: 4 }); await m.up();
}
async function rectangle(w, x, y) {
  await w.page.keyboard.press('Escape');
  await w.page.keyboard.press('r');
  await drag(w, x, y, x + 80, y + 60);
}
async function pen(w, points) {
  const cdp = await w.context.newCDPSession(w.page);
  const send = (type, [x, y]) =>
    cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force: 0.6 });
  await send('mousePressed', points[0]);
  for (const p of points.slice(1)) await send('mouseMoved', p);
  await send('mouseReleased', points.at(-1));
}
async function finger(w, points) {
  const cdp = await w.context.newCDPSession(w.page);
  const send = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p[0], y: p[1] }] : [] });
  await send('touchStart', points[0]);
  for (const p of points.slice(1)) await send('touchMove', p);
  await send('touchEnd');
}
async function select(w, id) {
  await w.page.keyboard.press('Escape');
  await inApp(w, (app, t) => app.setState({ selectedElementIds: { [t]: true } }), id);
  await until(() => inApp(w, (app, t) => Object.keys(app.state.selectedElementIds).join() === t, id), 'selection');
}
async function step(name, fn) {
  const t = Date.now();
  await fn();
  console.log(`ok  ${name} (${Date.now() - t} ms)`);
}
const shot = (w, name) => SHOTS && w.page.screenshot({ path: path.join(SHOTS, `${name}.png`) });

const A = await openWindow('laptop', { viewport: { width: 1280, height: 800 } });
const B = await openWindow('ipad', { viewport: { width: 1180, height: 820 }, hasTouch: true });
let id;
let failed = false;
try {
  await step('log in, wrong password refused', async () => {
    await A.page.goto(A.url);
    assert.equal(await A.page.evaluate(() => isSecureContext), false);
    await A.page.getByLabel('Password').fill('wrong-password');
    await A.page.getByRole('button', { name: 'Log in' }).click();
    await A.page.getByText('Wrong password').waitFor();
    for (const w of [A, B]) {
      if (w === B) await w.page.goto(w.url);
      await w.page.getByLabel('Password').fill(PASSWORD);
      await w.page.getByRole('button', { name: 'Log in' }).click();
      await w.page.getByRole('heading', { name: 'Drawings' }).waitFor();
    }
  });

  await step('home: create, rename, search, delete', async () => {
    for (const name of ['Shopping', 'House plan']) {
      A.answer = name;
      await A.page.getByRole('button', { name: 'New drawing' }).click();
      await A.page.locator('.excalidraw canvas').first().waitFor();
      await A.page.getByRole('button', { name: '← Drawings' }).click();
      await A.page.getByText(name).waitFor();
    }
    A.answer = 'Garden plan';
    await A.page.getByRole('button', { name: 'Rename House plan' }).click();
    await A.page.getByText('Garden plan').waitFor();
    await A.page.getByRole('button', { name: 'Delete Shopping' }).click();
    await A.page.getByText('Shopping').waitFor({ state: 'detached' });
    await A.page.getByLabel('Search drawings').fill('zzz');
    await A.page.getByText('No drawings match.').waitFor();
    await A.page.getByLabel('Search drawings').fill('GARDEN');
    await shot(A, 'home');
    await A.page.locator('.open').click();
    id = new URL(A.page.url()).pathname.split('/').pop();
    await B.page.goto(`${B.url}/d/${id}`);
    await agree(0, 'both open and empty');
  });

  await step('live sync both ways, mouse and pen', async () => {
    await rectangle(A, 300, 300);
    await agree(1, 'rectangle on both');
    await B.page.keyboard.press('p');
    await pen(B, Array.from({ length: 30 }, (_, i) => [500 + i * 6, 400 + Math.sin(i / 3) * 40]));
    await agree(2, 'pen stroke on both');
    assert.ok((await canvas(A)).some((e) => e.type === 'freedraw'));
  });

  await step('fingers do not draw once a pen is in use, but do draw without one', async () => {
    const swipe = Array.from({ length: 15 }, (_, i) => [600 + i * 8, 600]);
    assert.equal(await inApp(B, (app) => app.state.penMode), true);
    await finger(B, swipe);
    await sleep(300);
    await agree(2, 'no stroke from the finger');
    await inApp(B, (app) => app.setState({ penMode: false }));
    await finger(B, swipe);
    await agree(3, 'finger stroke');
    await B.page.keyboard.press('Escape');
    await B.page.keyboard.press('Control+z');
    await agree(2, 'undone');
    await inApp(B, (app) => app.setState({ scrollX: 0, scrollY: 0 }));
  });

  await step('text and background colour', async () => {
    await A.page.keyboard.press('Escape');
    await A.page.keyboard.press('t');
    await A.page.mouse.click(700, 250);
    await A.page.keyboard.type('Hello iPad');
    await A.page.keyboard.press('Escape');
    await agree(3, 'text on both');
    await inApp(A, (app) => app.setState({ viewBackgroundColor: '#fff5f5' }));
    await until(() => inApp(B, (app) => app.state.viewBackgroundColor === '#fff5f5'), 'background on B');
  });

  await step('both draw at the same time', async () => {
    await Promise.all([
      (async () => { for (let i = 0; i < 4; i++) await rectangle(A, 250 + i * 100, 550); })(),
      (async () => { for (let i = 0; i < 4; i++) await rectangle(B, 250 + i * 100, 650); })(),
    ]);
    await agree(11, 'all 8 rectangles');
  });

  await step('undo only undoes your own work, and syncs', async () => {
    await A.page.keyboard.press('Escape');
    await A.page.keyboard.press('Control+z');
    await agree(10, 'one gone');
    await A.page.keyboard.press('Control+Shift+z');
    await agree(11, 'back again');
  });

  await step('offline edits on both sides merge on reconnect', async () => {
    B.link.down('cut');
    await until(async () => (await status(B)).startsWith('Offline'), 'B notices');
    await rectangle(B, 850, 300);
    await rectangle(A, 850, 450);
    // Same element: A deletes the text, B is offline and does not touch it.
    const text = (await canvas(A)).find((e) => e.type === 'text');
    await select(A, text.id);
    await A.page.keyboard.press('Delete');
    await until(async () => !(await canvas(A)).some((e) => e.id === text.id), 'text deleted on A');
    assert.ok((await canvas(B)).some((e) => e.id === text.id), 'B still has the text');
    // Same element edited by both: more edits wins.
    const { id: target, x: start } = (await canvas(A)).find((e) => e.type === 'rectangle');
    for (const [w, key, n] of [[A, 'ArrowLeft', 2], [B, 'ArrowRight', 6]]) {
      await select(w, target);
      for (let i = 0; i < n; i++) await w.page.keyboard.press(key);
    }
    const xOf = async (w) => (await canvas(w)).find((e) => e.id === target).x;
    const expected = await xOf(B);
    assert.ok((await xOf(A)) < start && expected > start, 'both really moved it');
    await sleep(300);
    await shot(B, 'offline');
    B.link.up();
    await agree(12, 'merged');
    assert.equal(await xOf(A), expected);
    assert.ok(!(await canvas(B)).some((e) => e.id === text.id), 'the deletion reached B');
  });

  await step('tab closed while offline: work is sent from the home page', async () => {
    B.link.down('cut');
    await until(async () => (await status(B)).startsWith('Offline'), 'B notices');
    await rectangle(B, 950, 600);
    await sleep(400);
    await B.page.close();
    B.link.up();
    B.page = await B.context.newPage();
    B.watch(B.page);
    await B.page.goto(B.url);
    await until(async () => (await canvas(A)).length === 13, 'A receives it');
    await B.page.locator('.open').click();
    await agree(13, 'both');
  });

  await step('tab closed while offline: work is sent when the drawing is reopened', async () => {
    B.link.down('cut');
    await until(async () => (await status(B)).startsWith('Offline'), 'B notices');
    await rectangle(B, 1000, 200);
    await sleep(400);
    await B.page.close();
    B.link.up();
    B.page = await B.context.newPage();
    B.watch(B.page);
    await B.page.goto(`${B.url}/d/${id}`);
    await agree(14, 'both');
  });

  await step('picture sync, including one added offline', async () => {
    const drop = (w, color, x) => w.page.evaluate(async ([c, left]) => {
      const cv = Object.assign(document.createElement('canvas'), { width: 80, height: 80 });
      const g = cv.getContext('2d'); g.fillStyle = c; g.fillRect(0, 0, 80, 80);
      const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
      const data = new DataTransfer();
      data.items.add(new File([blob], 'p.png', { type: 'image/png' }));
      document.querySelector('.excalidraw .interactive, .excalidraw canvas').dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data, clientX: left, clientY: 200 }));
    }, [color, x]);
    await drop(A, 'tomato', 400);
    await agree(15, 'picture on both');
    B.link.down('cut');
    await until(async () => (await status(B)).startsWith('Offline'), 'B notices');
    await drop(B, 'seagreen', 550);
    await sleep(500);
    B.link.up();
    await agree(16, 'offline picture on both');
    for (const w of [A, B]) await until(() => inApp(w, (app) => Object.keys(app.files).length === 2), 'image data');
  });

  await step('older version: preview and restore', async () => {
    await sleep(4200);
    const before = (await canvas(A)).length;
    await A.page.keyboard.press('Escape');
    await A.page.keyboard.press('Control+a');
    await A.page.keyboard.press('Delete');
    await agree(0, 'everything deleted');
    await A.page.getByRole('button', { name: 'Versions' }).click();
    await A.page.locator('.versions li button').first().click();
    await A.page.locator('.versions-preview svg').waitFor();
    await sleep(300);
    await shot(A, 'versions');
    await A.page.getByRole('button', { name: 'Restore this version' }).click();
    await agree(before, 'restored on both');
  });

  await step('reload shows the same drawing', async () => {
    const before = same(await canvas(A));
    await A.page.reload();
    await agree(16, 'after reload');
    assert.equal(same(await canvas(A)), before, 'opening a drawing must not change it');
    await sleep(500);
    await shot(A, 'laptop'); await shot(B, 'ipad');
  });

  await step('silent network loss is noticed and recovers', async () => {
    B.link.down('silent');
    await rectangle(B, 1050, 500);
    await until(async () => (await status(B)).startsWith('Offline'), 'B notices the silence', 30_000);
    B.link.up();
    await agree(17, 'recovered');
  });

  assert.deepEqual(problems, []);
  console.log('ALL PASSED');
} catch (err) {
  failed = true;
  console.error('FAILED', err, problems);
  await shot(A, 'fail-laptop'); await shot(B, 'fail-ipad');
} finally {
  await browser.close();
  A.link.stop(); B.link.stop();
  await server.stop();
  process.exit(failed ? 1 : 0);
}
