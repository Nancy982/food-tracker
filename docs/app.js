// Entries are saved on this device first, then synced with Supabase.
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dayKey(new Date());
const nowTime = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const parseDay = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };
const shiftDay = (key, by) => { const d = parseDay(key); d.setDate(d.getDate() + by); return dayKey(d); };
const show = (n) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
const newId = () => crypto.randomUUID();

// ---- storage on this device ----
const request = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const opening = indexedDB.open('food-log', 1);
opening.onupgradeneeded = () => {
  opening.result.createObjectStore('entries', { keyPath: 'id' });
  opening.result.createObjectStore('meta');
};
const idb = await request(opening);
const store = (name, mode = 'readonly') => idb.transaction(name, mode).objectStore(name);
const getMeta = (key) => request(store('meta').get(key));
const setMeta = (key, value) => request(store('meta', 'readwrite').put(value, key));

// ---- state ----
let session = (await getMeta('session')) || null;   // { access, refresh, expiresAt, userId }
let entries = new Map();
let day = today();
let openedOn = day;      // the calendar day the app last saw, to roll over at midnight
let editing = null;
let syncing = false;
let syncAgain = false;

async function load() {
  entries = new Map((await request(store('entries').getAll())).map((e) => [e.id, e]));
}
const alive = () => [...entries.values()].filter((e) => !e.deleted);

async function save(entry) {
  const previous = entries.get(entry.id);
  // Always move forward, even if this device's clock was wrong earlier.
  const next = { ...entry, updatedAt: Math.max(Date.now(), (previous?.updatedAt || 0) + 1), pending: true };
  await request(store('entries', 'readwrite').put(next));
  entries.set(next.id, next);
  render();
  sync();
}

// ---- talking to Supabase ----
async function call(path, body, access) {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, ...(access && { Authorization: `Bearer ${access}` }) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw Object.assign(new Error('Can’t reach the database. Check your internet connection.'), { offline: true });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = data?.error_code || data?.code;
    const message = code === 'invalid_credentials' ? 'That email or password is not right.'
      : code === 'email_not_confirmed' ? 'This account’s email has not been confirmed yet.'
      : res.status === 429 ? 'Too many tries. Wait a few minutes and try again.'
      : res.status === 540 ? 'The Supabase project is paused. Restart it from the Supabase website.'
      : `The database could not save or load right now (error ${res.status}).`;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return data;
}
async function keepSession(data) {
  session = { access: data.access_token, refresh: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000, userId: data.user.id };
  await setMeta('session', session);
}
let refreshing = null;
async function freshAccess() {
  if (session.expiresAt - Date.now() > 60000) return session.access;
  refreshing ||= (async () => {
    const using = session;
    const stored = await getMeta('session');   // another tab may have renewed it already
    if (stored && stored.expiresAt - Date.now() > 60000) { session = stored; return; }
    try {
      const data = await call('/auth/v1/token?grant_type=refresh_token', { refresh_token: using.refresh });
      if (session === using) await keepSession(data);
    } catch (err) {
      if (err.status >= 400 && err.status < 500 && err.status !== 429) err.signedOut = true;
      throw err;
    }
  })().finally(() => { refreshing = null; });
  await refreshing;
  return session?.access;
}

async function sync() {
  if (!session) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  const user = session.userId;
  try {
    await load();
    const pushed = [...entries.values()].filter((e) => e.pending).slice(0, 1000);
    const known = await getMeta('sync');
    const replaced = !!known && known.userId !== user;   // a new account or project: send it everything
    const access = await freshAccess();
    if (session?.userId !== user) return;
    const result = await call('/rest/v1/rpc/sync_entries',
      { changes: pushed.map(({ pending, ...e }) => e), since: replaced ? 0 : known?.rev || 0 }, access);
    if (session?.userId !== user) return;
    const sent = new Map(pushed.map((e) => [e.id, e.updatedAt]));
    const received = new Set(result.entries.map((e) => e.id));

    const tx = idb.transaction(['entries', 'meta'], 'readwrite');
    const box = tx.objectStore('entries');
    const current = await request(box.getAll());
    const local = new Map(current.map((e) => [e.id, e]));
    for (const e of result.entries) {
      const mine = local.get(e.id);
      if (mine?.pending && mine.updatedAt !== sent.get(e.id)) continue;  // edited again meanwhile
      box.put({ ...e, pending: false });
    }
    if (replaced) for (const e of current) if (!received.has(e.id)) box.put({ ...e, pending: true });
    tx.objectStore('meta').put({ userId: result.userId, rev: result.rev }, 'sync');
    await new Promise((ok, no) => { tx.oncomplete = ok; tx.onerror = tx.onabort = () => no(tx.error); });
    await load();
    if (replaced || pushed.length === 1000) syncAgain = true;
    render();
    $('status').textContent = 'All changes saved';
  } catch (err) {
    if ((err.signedOut || err.status === 401) && session?.userId === user) {
      session = null;
      await setMeta('session', null);
      showScreen();
      $('signin-error').textContent = 'Please sign in again.';
    } else {
      const waiting = [...entries.values()].filter((e) => e.pending).length;
      $('status').textContent = err.offline
        ? (waiting ? `You’re offline. ${waiting} ${waiting === 1 ? 'change is' : 'changes are'} saved here and will sync later.` : 'You’re offline. Showing what is saved on this device.')
        : err.message;
    }
  } finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; sync(); }
  }
}

// ---- drawing ----
function showScreen() {
  $('app').hidden = !session;
  $('signin').hidden = !!session;
  if (!session) { if ($('editor').open) $('editor').close(); hideToast(); }
  else render();
}
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
function render() {
  const now = today();
  const date = parseDay(day);
  $('day-title').textContent = day === now ? 'Today' : day === shiftDay(now, -1) ? 'Yesterday'
    : date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...(day.slice(0, 4) !== now.slice(0, 4) && { year: 'numeric' }) });
  $('day-pick').value = day;

  const rows = alive().filter((e) => e.date === day).sort((a, b) => a.time.localeCompare(b.time) || a.updatedAt - b.updatedAt);
  const total = (key) => show(rows.reduce((sum, e) => sum + (e[key] || 0), 0));
  $('t-cal').textContent = total('calories');
  $('t-fiber').textContent = `${total('fiber')} g`;
  $('t-protein').textContent = `${total('protein')} g`;
  $('empty').hidden = rows.length > 0;
  $('list').replaceChildren(...rows.map((e) => {
    const button = el('button', 'entry');
    button.type = 'button';
    const [h, m] = e.time.split(':').map(Number);
    button.append(el('span', 'entry-time num', new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })));
    const middle = el('span', 'entry-name', e.name);
    const more = [e.kind === 'drink' && 'Drink', e.fiber !== null && `${show(e.fiber)} g fiber`, e.protein !== null && `${show(e.protein)} g protein`].filter(Boolean);
    if (more.length) middle.append(el('span', 'entry-more num', more.join(', ')));
    button.append(middle, el('span', 'entry-cal num', e.calories === null ? 'No calories set' : `${show(e.calories)} cal`));
    button.addEventListener('click', () => openEditor(e));
    const li = el('li');
    li.append(button);
    return li;
  }));
}
function goTo(key) { if (key) { day = key; render(); } }

// ---- adding and editing ----
const amounts = ['calories', 'fiber', 'protein'];
const latestByName = () => {
  const map = new Map();
  for (const e of alive().sort((a, b) => a.updatedAt - b.updatedAt)) map.set(e.name.toLowerCase(), e);
  return map;
};
function openEditor(entry) {
  editing = entry || null;
  $('editor-title').textContent = entry ? 'Edit entry' : 'Add food or drink';
  $('entry-form').elements.kind.value = entry?.kind || 'food';
  $('name').value = entry?.name || '';
  for (const k of amounts) $(k).value = entry?.[k] ?? '';
  $('date').value = entry?.date || day;
  $('time').value = entry?.time || nowTime();
  $('delete').hidden = !entry;
  setError('');
  $('known').replaceChildren(...[...latestByName().values()].slice(-300).reverse().map((e) => { const o = el('option'); o.value = e.name; return o; }));
  $('editor').showModal();
  if (!entry) $('name').focus();
}
function setError(message, field) {
  $('entry-error').textContent = message;
  for (const id of ['name', ...amounts, 'date', 'time']) $(id).toggleAttribute('aria-invalid', false);
  if (field) { $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
}
// Something you've had before: fill in its numbers, unless you've already typed some.
$('name').addEventListener('change', () => {
  const past = latestByName().get($('name').value.trim().toLowerCase());
  if (editing || !past || amounts.some((k) => $(k).value.trim())) return;
  for (const k of amounts) $(k).value = past[k] ?? '';
  $('entry-form').elements.kind.value = past.kind;
});
$('entry-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (!name) return setError('Give it a name.', 'name');
  const values = {};
  for (const k of amounts) {
    const text = $(k).value.trim().replace(',', '.');
    if (text && !/^(\d+\.?\d*|\.\d+)$/.test(text)) return setError(`Enter ${k} as a plain number, like 12 or 3.5.`, k);
    if (Number(text) > 20000) return setError(`That ${k} number looks too big.`, k);
    values[k] = text === '' ? null : Number(text);
  }
  if (!$('date').value) return setError('Choose a day.', 'date');
  if (!$('time').value) return setError('Choose a time.', 'time');
  const entry = {
    id: editing?.id || newId(), kind: $('entry-form').elements.kind.value, name, ...values,
    date: $('date').value, time: $('time').value.slice(0, 5), deleted: false,
  };
  try { await save(entry); } catch { return setError('This device could not save the entry. Check its free storage.'); }
  $('editor').close();
  goTo(entry.date);
});
$('cancel').addEventListener('click', () => $('editor').close());
$('delete').addEventListener('click', async () => {
  const entry = editing;
  await save({ ...entry, deleted: true });
  $('editor').close();
  showToast(`Deleted ${entry.name}`, () => save({ ...entry, deleted: false }));
});

let toastTimer;
function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }
function showToast(message, undo) {
  $('toast').firstElementChild.textContent = message.length > 40 ? `${message.slice(0, 38)}…` : message;
  $('toast').lastElementChild.onclick = () => { hideToast(); undo(); };
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 7000);
}

// ---- signing in and out ----
$('signin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter || $('signin-form').querySelector('button');
  $('signin-error').textContent = '';
  if (!SUPABASE_URL) { $('signin-error').textContent = 'The app is not connected to its database yet.'; return; }
  button.disabled = true;
  try {
    await keepSession(await call('/auth/v1/token?grant_type=password', { email: $('email').value.trim(), password: $('password').value }));
    $('password').value = '';
    day = openedOn = today();
    $('status').textContent = '';
    showScreen();
    navigator.storage?.persist?.();
    sync();
  } catch (err) { $('signin-error').textContent = err.message; }
  finally { button.disabled = false; }
});
$('signout').addEventListener('click', async () => {
  const waiting = [...entries.values()].filter((e) => e.pending).length;
  if (!confirm(waiting
    ? `${waiting} not yet synced will be lost from this device. Sign out anyway?`
    : 'Sign out and remove your entries from this device? They stay in your account.')) return;
  await freshAccess().then((access) => call('/auth/v1/logout?scope=local', {}, access)).catch(() => {});
  session = null;
  const tx = idb.transaction(['entries', 'meta'], 'readwrite');
  tx.objectStore('entries').clear();
  tx.objectStore('meta').delete('session');
  tx.objectStore('meta').delete('sync');
  await new Promise((ok) => { tx.oncomplete = ok; });
  entries.clear();
  render();
  showScreen();
});

// ---- a copy to keep: opens in Numbers or Excel ----
$('download').addEventListener('click', async () => {
  const cell = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
  const rows = alive().sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))
    .map((e) => [e.date, e.time, e.kind, e.name, e.calories, e.fiber, e.protein].map(cell).join(','));
  const text = '\ufeff' + ['Date,Time,Type,Name,Calories,Fiber (g),Protein (g)', ...rows].join('\r\n');
  const file = new File([text], `food-log-${today()}.csv`, { type: 'text/csv' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] }).catch(() => {});
    return;
  }
  const link = el('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
});

$('prev').addEventListener('click', () => goTo(shiftDay(day, -1)));
$('next').addEventListener('click', () => goTo(shiftDay(day, 1)));
$('day-pick').addEventListener('change', (e) => goTo(e.target.value || today()));
$('add').addEventListener('click', () => openEditor());

function wake() {
  if (document.hidden) return;
  if (openedOn !== today()) { if (day === openedOn) day = today(); openedOn = today(); if (session) render(); }
  sync();
}
document.addEventListener('visibilitychange', wake);
addEventListener('online', wake);
setInterval(wake, 60000);

await load();
showScreen();
sync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
