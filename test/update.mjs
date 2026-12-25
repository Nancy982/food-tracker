// New releases reaching an open app. Changes docs/, so run it on a copy, with that copy's `test/run.sh serve` running.
import { readFileSync, writeFileSync } from 'node:fs';
import { test, assert } from './chrome.mjs';
await test(async ({ run, shot, seen, click, step, face, reload, signIn, wait, errors }) => {
  await signIn(); await reload();
  // Browsers may take up to 30 seconds to hand over to a new version.
  const titled = async (t) => { for (let i = 0; i < 80 && !(await run('document.title').catch(() => '')).startsWith(t); i++) await wait(500); await wait(800); };
  // a release while the app is open: it restarts by itself, but not while a form is open
  const sw = new URL('../docs/sw.js', import.meta.url), page2 = new URL('../docs/index.html', import.meta.url);
    await click('update'); await wait(1200);
    assert.match(await run(`document.getElementById('version').textContent`), /up to date/); await shot('update'); step('the update button says when it is up to date');
    writeFileSync(page2, readFileSync(page2, 'utf8').replace('<title>Food log', '<title>New release'));
    writeFileSync(sw, readFileSync(sw, 'utf8').replace(/food-log-\d+/, 'food-log-999'));
    await click('add'); await run(`document.dispatchEvent(new Event('visibilitychange'))`); await wait(2000);
    assert.equal(await run('document.title'), 'Food log'); assert.ok(await seen('editor')); step('an update waits while a form is open');
    await click('cancel'); await titled('New release');
    assert.equal(await run('document.title'), 'New release'); assert.ok(await seen('app')); step('then the new version loads by itself, still signed in');
    writeFileSync(page2, readFileSync(page2, 'utf8').replace('<title>New release', '<title>Newer release'));
    writeFileSync(sw, readFileSync(sw, 'utf8').replace('food-log-999', 'food-log-1000'));
    await click('update'); await titled('Newer release');
    assert.equal(await run('document.title'), 'Newer release'); assert.ok(await seen('app')); step('the update button loads a new version');
});
