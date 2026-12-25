// Face ID, password and 2-step sign-in. Start `test/run.sh serve` first.
import { test, assert } from './chrome.mjs';
await test(async ({ run, shot, seen, click, step, face, reload, signIn, wait, errors }) => {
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
  // 2-step sign-in
  await run(`window.confirm = () => true`);
  const save2 = (id) => run(`document.getElementById('${id}').requestSubmit()`), text = (id) => run(`document.getElementById('${id}').textContent`);
  await click('twostep'); await wait(700); assert.ok(await seen('two-step')); await shot('twostep-setup');
  assert.match(await run(`document.getElementById('two-step-link').href`), /^otpauth:/);
  await run(`document.getElementById('two-step-code').value='000000'`); await save2('two-step-form'); await wait(600);
  assert.match(await text('two-step-error'), /not right/); assert.equal(await text('twostep'), 'Turn on 2-step sign-in'); step('2-step does not turn on with a wrong code');
  await click('two-step-cancel'); await click('twostep'); await wait(700); step('setup can be started again');
  await run(`document.getElementById('two-step-code').value='123 456'`); await save2('two-step-form'); await wait(800);
  assert.ok(!await seen('two-step')); assert.equal(await text('twostep'), 'Turn off 2-step sign-in'); step('2-step turns on with the right code');
  await run(`document.getElementById('signout').click()`); await wait(800); await signIn();
  assert.ok(await seen('code-form')); assert.ok(!await seen('app')); await shot('twostep-code');
  await reload(); assert.ok(await seen('signin-form')); assert.ok(!await seen('app')); step('password alone does not open the app, even after a reload');
  const stolen = await run(`(async () => { const post = (p, b, t) => fetch(p, { method: 'POST', body: JSON.stringify(b), headers: t ? { Authorization: 'Bearer ' + t } : {} }).then((r) => r.json());
    const t = (await post('/auth/v1/token?grant_type=password', { password: 'local-test-only-pass' })).access_token; return (await post('/rest/v1/rpc/sync_entries', { changes: [], since: 0 }, t)).entries.length + (await post('/rest/v1/rpc/sync_recipes', { changes: [], since: 0 }, t)).entries.length; })()`);
  assert.equal(stolen, 0); step('a stolen password gets nothing straight from the database');
  await signIn(); await run(`code.value='111111'`); await save2('code-form'); await wait(600);
  assert.match(await text('code-error'), /not right/); assert.ok(!await seen('app')); step('a wrong code is refused');
  await run(`code.value='123456'`); await save2('code-form'); await wait(900); assert.ok(await seen('app')); assert.match(await text('status'), /saved/); step('password and code open the app and sync');
  await run(`window.confirm = () => true`); await click('twostep'); await wait(700); assert.equal(await text('twostep'), 'Turn on 2-step sign-in'); step('2-step can be turned off');
  const framed = await run(`new Promise((ok) => { const f = document.createElement('iframe'); f.src = '/'; f.onload = () => setTimeout(() => { ok(f.contentDocument.body.children.length); f.remove(); }, 700); document.body.append(f); })`);
  assert.equal(framed, 0); errors.splice(0, errors.length, ...errors.filter((e) => !/inside another page/.test(e))); step('the app refuses to run inside another website');
});
