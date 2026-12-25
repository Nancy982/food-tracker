import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'food-test-'));
const env = { ...process.env, FOOD_DATA_DIR: dir, FOOD_PORT: '4899' };
const file = new URL('../server/server.mjs', import.meta.url).pathname.replaceAll('%20', ' ');
const password = randomBytes(12).toString('hex');
const origin = 'https://someone.github.io';
assert.notEqual(spawnSync(process.execPath, [file, 'set-password'], { env, input: 'short' }).status, 0);
assert.equal(spawnSync(process.execPath, [file, 'set-password'], { env, input: password + '\n' }).status, 0);
assert.equal(spawnSync(process.execPath, [file, 'set-origin', origin + '/food/'], { env }).status, 0);
const child = spawn(process.execPath, [file], { env });
await new Promise((ok) => child.stdout.once('data', ok));
after(() => { child.kill(); rmSync(dir, { recursive: true }); });

const post = async (path, body, token, headers = {}) => {
  const res = await fetch('http://127.0.0.1:4899/api/' + path, {
    method: 'POST', body: JSON.stringify(body), headers: { ...headers, ...(token && { Authorization: `Bearer ${token}` }) },
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const entry = (more) => ({ id: randomUUID(), kind: 'food', name: 'Oats', calories: 300, fiber: 8.5, protein: null,
  date: '2026-01-31', time: '08:05', updatedAt: 100, deleted: false, ...more });
let token;

test('nothing is readable without signing in', async () => {
  assert.equal((await post('sync', {})).status, 401);
  assert.equal((await post('sync', {}, 'x'.repeat(43))).status, 401);
});
test('sign in, store and read back', async () => {
  token = (await post('login', { password })).body.token;
  const e = entry();
  const first = (await post('sync', { changes: [e] }, token)).body;
  assert.deepEqual(first.entries, [e]);
  assert.equal((await post('sync', { since: first.rev, dbId: first.dbId }, token)).body.entries.length, 0);
  assert.equal((await post('sync', { since: first.rev, dbId: 'other' }, token)).body.entries.length, 1);
});
test('newest edit wins and the loser is corrected', async () => {
  const e = entry({ name: 'Tea', kind: 'drink', updatedAt: 200 });
  await post('sync', { changes: [e] }, token);
  const stale = await post('sync', { changes: [{ ...e, name: 'Old', updatedAt: 150 }] }, token);
  assert.equal(stale.body.entries.find((x) => x.id === e.id).name, 'Tea');
});
test('bad entries are refused', async () => {
  for (const bad of [{ calories: -1 }, { calories: '5' }, { date: '2026-02-30' }, { time: '24:00' }, { name: ' ' }, { id: 'x' }])
    assert.equal((await post('sync', { changes: [entry(bad)] }, token)).status, 400, JSON.stringify(bad));
});
test('only the chosen website may call it from a browser', async () => {
  assert.equal((await post('sync', {}, token, { Origin: origin })).headers.get('access-control-allow-origin'), origin);
  assert.equal((await post('sync', {}, token, { Origin: 'https://evil.example' })).headers.get('access-control-allow-origin'), null);
});
test('files outside the site are not served', async () => {
  for (const p of ['/..%2fserver%2fserver.mjs', '/%2e%2e/server/server.mjs', '/nope.html', '/%'])
    assert.ok((await fetch('http://127.0.0.1:4899' + p)).status >= 400, p);
});
test('sign out ends the session; repeated wrong passwords lock sign-in', async () => {
  await post('logout', {}, token);
  assert.equal((await post('sync', {}, token)).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await post('login', { password: 'wrong' })).status, 401);
  assert.equal((await post('login', { password })).status, 429);
});
