import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SESSION_MS = 90 * 24 * 3600_000;
const COOKIE = 'my_excalidraw_session';
const MAX_TRIES = 5;
const LOCK_MS = 60_000;

const sha = (text) => createHash('sha256').update(text).digest('hex');
const scrypt = (password, salt) => scryptSync(password, salt, 32, { N: 2 ** 15, maxmem: 64 * 1024 * 1024 });

export function setPassword(db, password) {
  const salt = randomBytes(16);
  const value = `${salt.toString('hex')}:${scrypt(password, salt).toString('hex')}`;
  db.q('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run('password', value);
  db.q('DELETE FROM sessions').run(); // signs out every device
}

export const hasPassword = (db) => !!db.q('SELECT 1 FROM config WHERE key = ?').get('password');

function checkPassword(db, password) {
  const [salt, hash] = db.q('SELECT value FROM config WHERE key = ?').get('password').value.split(':');
  return timingSafeEqual(Buffer.from(hash, 'hex'), scrypt(password, Buffer.from(salt, 'hex')));
}

const readToken = (req) =>
  (req.headers.cookie ?? '').split('; ').find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

export function isLoggedIn(db, req) {
  const token = readToken(req);
  return !!token && !!db.q('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(sha(token), Date.now());
}

const failures = new Map(); // ip -> { count, until }

// Returns { status, cookie? }
export function login(db, ip, password) {
  const f = failures.get(ip);
  if (f && f.count >= MAX_TRIES && f.until > Date.now()) return { status: 429 };
  if (typeof password !== 'string' || password.length > 1000 || !checkPassword(db, password)) {
    const count = f && f.until > Date.now() ? f.count + 1 : 1;
    failures.set(ip, { count, until: Date.now() + LOCK_MS });
    return { status: 401 };
  }
  failures.delete(ip);
  const token = randomBytes(32).toString('base64url');
  db.q('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.q('INSERT INTO sessions VALUES (?, ?)').run(sha(token), Date.now() + SESSION_MS);
  return { status: 200, cookie: `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` };
}

export function logout(db, req) {
  const token = readToken(req);
  if (token) db.q('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
  return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
