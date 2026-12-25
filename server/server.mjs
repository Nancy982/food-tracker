// Food tracker server. Runs on your Mac, uses only what ships with Node 24+.
//   node server.mjs                 start the server
//   node server.mjs set-password    read a new password from stdin, sign out every device
//   node server.mjs set-origin URL  the GitHub Pages site allowed to talk to this server
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { mkdirSync, chmodSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.FOOD_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'FoodTracker', 'data');
const siteDir = resolve(process.env.FOOD_SITE_DIR || join(here, '..', 'docs'));
const port = Number(process.env.FOOD_PORT || 4870);

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const dbPath = join(dataDir, 'food.db');
const db = new DatabaseSync(dbPath);
chmodSync(dbPath, 0o600);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, last_used INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL, name TEXT NOT NULL,
    calories REAL, fiber REAL, protein REAL,          -- fiber and protein in grams
    date TEXT NOT NULL, time TEXT NOT NULL,           -- local YYYY-MM-DD and HH:MM
    updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entries_rev ON entries (rev);
`);

const getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
if (!getSetting('db_id')) setSetting('db_id', randomUUID());

// ---- passwords and sessions ----
const SESSION_MS = 90 * 24 * 3600 * 1000;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const scrypt = (password, salt) => scryptSync(password, salt, 64, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });

function setPassword(password) {
  if (password.length < 10) throw new Error('Use at least 10 characters.');
  const salt = randomBytes(16);
  setSetting('password', `${salt.toString('hex')}:${scrypt(password, salt).toString('hex')}`);
  db.exec('DELETE FROM sessions');
}
function checkPassword(password) {
  const stored = getSetting('password');
  if (!stored) return false;
  const [salt, hash] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  return timingSafeEqual(hash, scrypt(password, salt));
}
function sessionFrom(req) {
  const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1];
  if (!token) return null;
  const hash = sha(token);
  const row = db.prepare('SELECT last_used FROM sessions WHERE token_hash = ?').get(hash);
  if (!row) return null;
  if (Date.now() - row.last_used > SESSION_MS) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  db.prepare('UPDATE sessions SET last_used = ? WHERE token_hash = ?').run(Date.now(), hash);
  return hash;
}
// Five wrong passwords in 15 minutes pauses sign-in for everyone until the window passes.
let failures = [];
const lockedOut = () => (failures = failures.filter((t) => Date.now() - t < 15 * 60 * 1000)).length >= 5;

// ---- entries ----
const validDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === s;
};
const validAmount = (n) => n === null || (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 20000);
const validEntry = (e) =>
  e && typeof e === 'object' &&
  typeof e.id === 'string' && /^[0-9a-f-]{36}$/.test(e.id) &&
  (e.kind === 'food' || e.kind === 'drink') &&
  typeof e.name === 'string' && e.name.trim().length > 0 && e.name.length <= 120 &&
  validAmount(e.calories) && validAmount(e.fiber) && validAmount(e.protein) &&
  validDate(e.date) && typeof e.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(e.time) &&
  Number.isSafeInteger(e.updatedAt) && e.updatedAt > 0 && typeof e.deleted === 'boolean';

const upsert = db.prepare(`
  INSERT INTO entries (id, kind, name, calories, fiber, protein, date, time, updated_at, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, calories = excluded.calories,
    fiber = excluded.fiber, protein = excluded.protein, date = excluded.date, time = excluded.time,
    updated_at = excluded.updated_at, deleted = excluded.deleted, rev = excluded.rev
  WHERE excluded.updated_at > entries.updated_at`);
const latestRev = () => db.prepare('SELECT COALESCE(MAX(rev), 0) AS r FROM entries').get().r;
const toClient = (r) => ({
  id: r.id, kind: r.kind, name: r.name, calories: r.calories, fiber: r.fiber, protein: r.protein,
  date: r.date, time: r.time, updatedAt: r.updated_at, deleted: !!r.deleted,
});

// Stores the device's changes (newest edit wins), then returns everything newer than `since`.
function sync({ changes, since, dbId }) {
  const ownId = getSetting('db_id');
  db.exec('BEGIN IMMEDIATE');
  try {
    let rev = latestRev();
    for (const e of changes)
      upsert.run(e.id, e.kind, e.name.trim(), e.calories, e.fiber, e.protein, e.date, e.time, e.updatedAt, e.deleted ? 1 : 0, ++rev);
    const rows = new Map();
    for (const r of db.prepare('SELECT * FROM entries WHERE rev > ?').all(dbId === ownId ? since : 0)) rows.set(r.id, r);
    const one = db.prepare('SELECT * FROM entries WHERE id = ?');
    for (const e of changes) rows.set(e.id, one.get(e.id));
    const result = { dbId: ownId, rev: latestRev(), entries: [...rows.values()].map(toClient) };
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---- http ----
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 2_000_000) throw new HttpError(413, 'Too much data at once.');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {}; }
  catch { throw new HttpError(400, 'Could not read that request.'); }
}
const sendJson = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function api(req, res, path) {
  if (req.method !== 'POST') throw new HttpError(405, 'Not allowed.');
  if (path === '/api/login') {
    if (lockedOut()) throw new HttpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
    const { password } = await readJson(req);
    if (!getSetting('password')) throw new HttpError(503, 'No password has been set on your Mac yet. Run setup.sh first.');
    if (typeof password !== 'string' || password.length > 500 || !checkPassword(password)) {
      failures.push(Date.now());
      throw new HttpError(401, 'That password is not right.');
    }
    failures = [];
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run(sha(token), Date.now());
    return sendJson(res, 200, { token });
  }
  const session = sessionFrom(req);
  if (!session) throw new HttpError(401, 'Please sign in again.');
  if (path === '/api/logout') {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session);
    return sendJson(res, 200, {});
  }
  if (path === '/api/sync') {
    const { changes = [], since = 0, dbId = null } = await readJson(req);
    if (!Array.isArray(changes) || !changes.every(validEntry) || !Number.isSafeInteger(since))
      throw new HttpError(400, 'One of the entries is not valid.');
    return sendJson(res, 200, sync({ changes, since, dbId }));
  }
  throw new HttpError(404, 'Not found.');
}

const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
};
async function site(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed.');
  let file;
  try { file = resolve(join(siteDir, decodeURIComponent(path === '/' ? '/index.html' : path))); }
  catch { throw new HttpError(400, 'Bad address.'); }
  if (!file.startsWith(siteDir + sep) || !types[extname(file)]) throw new HttpError(404, 'Not found.');
  const body = await readFile(file).catch(() => { throw new HttpError(404, 'Not found.'); });
  res.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function start() {
  createServer(async (req, res) => {
    const path = (req.url || '/').split('?')[0];
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (!path.startsWith('/api/')) return await site(req, res, path);
      const allowed = getSetting('origin');
      res.setHeader('Vary', 'Origin');
      if (allowed && req.headers.origin === allowed) {
        res.setHeader('Access-Control-Allow-Origin', allowed);
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'POST');
        res.setHeader('Access-Control-Max-Age', '600');
      }
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      await api(req, res, path);
    } catch (err) {
      if (!err.status) console.error(err);
      if (res.headersSent) return res.destroy();
      sendJson(res, err.status || 500, { error: err.status ? err.message : 'Something went wrong on your Mac.' });
    }
    // Only this Mac can connect directly; phones come in through Tailscale's HTTPS.
  }).listen(port, '127.0.0.1', () => console.log(`Food tracker running at http://localhost:${port}`));
}

const [command, value] = process.argv.slice(2);
try {
  if (command === 'set-password') {
    setPassword(readFileSync(0, 'utf8').replace(/\r?\n$/, ''));
    console.log('Password saved.');
  } else if (command === 'set-origin') {
    setSetting('origin', new URL(value).origin);
    console.log(`Allowed website: ${getSetting('origin')}`);
  } else if (command) {
    throw new Error(`Unknown command: ${command}`);
  } else start();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
