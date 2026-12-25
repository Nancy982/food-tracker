// Opens the app in a temporary Chrome with a pretend Face ID, for lock.mjs and update.mjs.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
export { assert };
const port = process.env.APP_PORT || 4871, debug = Number(port) + 5000;
const dir = mkdtempSync(join(tmpdir(), 'food-lock-')), shots = process.argv[2];
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--remote-debugging-port=${debug}`, `--user-data-dir=${dir}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stop = (code) => { chrome.once('exit', () => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); process.exit(code); }); chrome.kill(); };
setTimeout(() => { console.error('timed out'); stop(1); }, 90000).unref();
export async function test(body) {
  try {
    let page;
    for (let i = 0; i < 40 && !page; i++) { await wait(250); page = await fetch(`http://127.0.0.1:${debug}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null); }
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
    await send('Page.navigate', { url: `http://localhost:${port}/` }); await wait(1500);
    await body({ run, shot, seen, click, step, face, reload, signIn, wait, errors });
    assert.deepEqual(errors, []); step('no page errors');
    stop(0);
  } catch (err) { console.error(err); stop(1); }
}
