// Drives the app in a temporary Chrome with a pretend Face ID. Start `test/run.sh serve` first.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const dir = mkdtempSync(join(tmpdir(), 'food-lock-')), shots = process.argv[2];
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--remote-debugging-port=9378', `--user-data-dir=${dir}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stop = (code) => { chrome.once('exit', () => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); process.exit(code); }); chrome.kill(); };
setTimeout(() => { console.error('timed out'); stop(1); }, 50000).unref();
try {
  let page;
  for (let i = 0; i < 40 && !page; i++) { await wait(250); page = await fetch('http://127.0.0.1:9378/json').then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null); }
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let n = 0; const waiting = new Map(), errors = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description); waiting.get(d.id)?.(d.result || d); };
  const send = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception.description); return r.result.value; };
  const shot = async (name) => shots && writeFileSync(join(shots, name + '.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  const seen = (id) => run(`document.getElementById('${id}').checkVisibility()`);
  const click = (id) => run(`document.getElementById('${id}').click()`);
  const step = (what) => console.log('ok:', what);
  await send('Page.enable'); await send('Runtime.enable'); await send('WebAuthn.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari' });
  const { authenticatorId } = await send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  const face = (isUserVerified) => send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified });
  const reload = async () => { await send('Page.reload'); await wait(1500); };
  const signIn = async () => { await run(`email.value='t@example.com'; password.value='local-test-only-pass'; document.getElementById('signin-form').requestSubmit()`); await wait(1000); };
  await send('Page.navigate', { url: 'http://localhost:4871/' }); await wait(1500);

  await run(`password.value='abc'`); await click('show-password');
  assert.equal(await run('password.type'), 'text'); await shot('password'); await click('show-password');
  assert.equal(await run('password.type'), 'password'); step('password shows and hides');
  await click('show-password'); await signIn();
  assert.equal(await run('password.type'), 'password'); assert.ok(await seen('app')); step('signs in, password hidden again');
  assert.equal(await run('faceid.textContent'), 'Use Face ID'); await reload();
  assert.ok(await seen('app')); step('no lock until it is turned on');

  assert.ok(await seen('face-offer')); await shot('offer');
  await click('face-yes'); await wait(600); assert.ok(!await seen('face-offer'));
  assert.equal(await run('faceid.textContent'), 'Turn off Face ID'); await shot('on'); step('turns on');
  await reload(); assert.ok(await seen('app')); step('right face opens it');

  await face(false); await reload();
  assert.ok(await seen('lock')); assert.ok(!await seen('app')); step('wrong face: stays locked, entries hidden');
  await click('unlock'); await wait(600);
  assert.match(await run(`document.getElementById('lock-error').textContent`), /did not work/); assert.ok(!await seen('app')); await shot('locked'); step('failed try says so');
  await face(true); await click('unlock'); await wait(600); assert.ok(await seen('app')); step('unlocks on the next try');

  const away = (ms) => run(`(() => { const real = Date.now; Object.defineProperty(document,'hidden',{value:true,configurable:true}); document.dispatchEvent(new Event('visibilitychange')); Date.now = () => real() + ${ms}; delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); Date.now = real; })()`);
  await click('add'); await run(`document.getElementById('name').value='Half typed'`); await face(false);
  await away(20000); await wait(300); assert.ok(!await seen('lock')); step('a quick app switch does not lock');
  await away(90000); await wait(600); assert.ok(await seen('lock')); assert.ok(!await seen('editor')); step('over a minute away locks, open form hidden');
  await face(true); await click('unlock'); await wait(600);
  assert.ok(await seen('editor')); assert.equal(await run(`document.getElementById('name').value`), 'Half typed'); step('half-typed entry is still there after');
  await click('cancel');

  await face(false); await reload(); await click('use-password'); await wait(600);
  assert.ok(await seen('signin')); await signIn(); assert.ok(await seen('app')); assert.equal(await run('faceid.textContent'), 'Use Face ID'); step('password works as the fallback');
  // a release while the app is open: it restarts by itself, but not while a form is open
  const sw = new URL('../docs/sw.js', import.meta.url), page2 = new URL('../docs/index.html', import.meta.url);
  if (process.argv[3] === 'update') {
    await click('update'); await wait(1200);
    assert.match(await run(`document.getElementById('version').textContent`), /up to date/); await shot('update'); step('the update button says when it is up to date');
    writeFileSync(sw, readFileSync(sw, 'utf8').replace(/food-log-\d+/, 'food-log-999'));
    writeFileSync(page2, readFileSync(page2, 'utf8').replace('<title>Food log', '<title>New release'));
    await click('add'); await run(`document.dispatchEvent(new Event('visibilitychange'))`); await wait(2000);
    assert.equal(await run('document.title'), 'Food log'); assert.ok(await seen('editor')); step('an update waits while a form is open');
    await click('cancel'); await wait(2000);
    assert.equal(await run('document.title'), 'New release'); assert.ok(await seen('app')); step('then the new version loads by itself, still signed in');
    writeFileSync(sw, readFileSync(sw, 'utf8').replace('food-log-999', 'food-log-1000'));
    writeFileSync(page2, readFileSync(page2, 'utf8').replace('<title>New release', '<title>Newer release'));
    await click('update'); await wait(2500);
    assert.equal(await run('document.title'), 'Newer release'); assert.ok(await seen('app')); step('the update button loads a new version');
  }
  assert.deepEqual(errors, []); step('no page errors');
  stop(0);
} catch (err) { console.error(err); stop(1); }
