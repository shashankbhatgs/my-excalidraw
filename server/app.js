import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { isLoggedIn, login, logout } from './auth.js';

const DIST = path.resolve(import.meta.dirname, '../web/dist');
const MAX_BODY = 64 * 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'JSON only');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks)) ?? {};
  } catch {
    throw new HttpError(400, 'Bad JSON');
  }
}

const validElements = (els) =>
  Array.isArray(els) &&
  els.every((el) => el && typeof el.id === 'string' && Number.isSafeInteger(el.version) && Number.isSafeInteger(el.versionNonce));

const cleanName = (name) => {
  const text = typeof name === 'string' ? name.trim().slice(0, 200) : '';
  if (!text) throw new HttpError(400, 'Name is required');
  return text;
};

export function createApp(db) {
  const rooms = new Map(); // drawing id -> Set of sockets
  const broadcast = (drawingId, message, except) => {
    const text = JSON.stringify(message);
    for (const ws of rooms.get(drawingId) ?? []) if (ws !== except) ws.send(text);
  };
  const push = (drawingId, elements, options, from) => {
    if (!validElements(elements)) throw new HttpError(400, 'Bad elements');
    const result = db.push(drawingId, elements, options);
    if (result?.accepted.length) broadcast(drawingId, { t: 'update', elements: result.accepted }, from);
    return result;
  };

  async function api(req, res, parts) {
    const send = (data, status = 200, headers = {}) => {
      const body = typeof data === 'string' ? data : JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }).end(body);
    };
    const route = `${req.method} ${parts[0]}`;

    if (route === 'POST login') {
      const { password } = await readJson(req);
      const { status, cookie } = login(db, req.socket.remoteAddress, password);
      return send({ ok: status === 200 }, status, cookie && { 'Set-Cookie': cookie });
    }
    if (!isLoggedIn(db, req)) throw new HttpError(401, 'Please log in');
    if (route === 'POST logout') return send({ ok: true }, 200, { 'Set-Cookie': logout(db, req) });
    if (parts[0] !== 'drawings') throw new HttpError(404, 'Not found');

    const [, id, kind, subId, action] = parts;
    if (!id) {
      if (req.method === 'GET') return send(db.listDrawings());
      if (req.method === 'POST') return send(db.createDrawing(cleanName((await readJson(req)).name)), 201);
      throw new HttpError(405, 'Not allowed');
    }

    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : null;
    if (!db.getDrawing(id)) throw new HttpError(404, 'Drawing not found');

    switch ([req.method, kind, subId && ':id', action].filter(Boolean).join(' ')) {
      case 'PATCH':
        db.renameDrawing(id, cleanName(body.name));
        return send({ ok: true });
      case 'DELETE':
        db.deleteDrawing(id);
        broadcast(id, { t: 'deleted' });
        for (const ws of rooms.get(id) ?? []) ws.close();
        return send({ ok: true });
      case 'POST push': // used by the home page to send leftovers from an earlier offline session
        push(id, body.elements, { cameBack: true });
        return send({ ok: true });
      case 'GET files :id': {
        const file = db.getFile(id, subId);
        if (!file) throw new HttpError(404, 'File not found');
        return send(file);
      }
      case 'PUT files :id':
        if (body.id !== subId || typeof body.dataURL !== 'string') throw new HttpError(400, 'Bad file');
        db.putFile(id, body);
        broadcast(id, { t: 'file', id: subId });
        return send({ ok: true });
      case 'GET versions':
        return send(db.listVersions(id));
      case 'GET versions :id': {
        const elements = db.getVersion(id, subId);
        if (!elements) throw new HttpError(404, 'Version not found');
        return send(elements);
      }
      case 'POST versions :id restore': {
        const changes = db.restoreVersion(id, subId);
        if (!changes) throw new HttpError(404, 'Version not found');
        broadcast(id, { t: 'update', elements: changes });
        return send({ ok: true });
      }
      default:
        throw new HttpError(404, 'Not found');
    }
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed');
    let file = path.join(DIST, pathname);
    const inside = file.startsWith(DIST + path.sep);
    let stat = inside ? statSync(file, { throwIfNoEntry: false }) : null;
    if (!stat?.isFile()) {
      if (path.extname(pathname)) throw new HttpError(404, 'Not found');
      file = path.join(DIST, 'index.html'); // app routes such as /d/<id>
      stat = statSync(file);
    }
    const fixed = /^[\\/](assets|fonts)[\\/]/.test(file.slice(DIST.length));
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': fixed ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (pathname.startsWith('/api/')) await api(req, res, pathname.slice(5).split('/'));
      else serveStatic(req, res, pathname);
    } catch (err) {
      const status = err.status ?? (err instanceof URIError || err.code === 'ERR_INVALID_URL' ? 400 : 500);
      if (status === 500) console.error(err);
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status === 500 ? 'Server error' : err.message }));
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    let url, sameSite;
    try {
      url = new URL(req.url, 'http://x');
      sameSite = new URL(req.headers.origin).host === req.headers.host;
    } catch {}
    if (url?.pathname !== '/ws' || !sameSite) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
      // Browsers can't read a refused upgrade's status, so refuse with a message instead.
      const refuse = (t) => {
        ws.send(JSON.stringify({ t }));
        ws.close();
      };
      if (!isLoggedIn(db, req)) return refuse('login');
      const id = url.searchParams.get('drawing');
      const drawing = db.getDrawing(id);
      if (!drawing) return refuse('deleted');
      join(ws, drawing);
    });
  });

  function join(ws, drawing) {
    const { id, name } = drawing;
    if (!rooms.has(id)) rooms.set(id, new Set());
    rooms.get(id).add(ws);
    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    ws.on('close', () => {
      rooms.get(id)?.delete(ws);
      if (!rooms.get(id)?.size) rooms.delete(id);
    });
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data);
        if (msg.t === 'ping') return ws.send('{"t":"pong"}');
        if (msg.t !== 'push') return;
        const result = push(id, msg.elements, { cameBack: !!msg.cameBack }, ws);
        if (result) ws.send(JSON.stringify({ t: 'ack', seq: msg.seq, winners: result.winners }));
      } catch (err) {
        console.error('Sync message failed:', err.message);
        ws.close(); // the browser keeps its changes and tries again
      }
    });
    ws.send(JSON.stringify({ t: 'init', name, elements: db.getElements(id), files: db.listFileIds(id) }));
  }

  // Drop connections that died silently, e.g. a sleeping iPad.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.alive === false) ws.terminate();
      ws.alive = false;
      if (ws.readyState === ws.OPEN) ws.ping();
    }
  }, 30_000);

  return {
    server,
    close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
