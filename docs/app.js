// Entries are saved on this device first, then synced with the database on the Mac.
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
const onGitHub = location.hostname.endsWith('.github.io');
let token = await getMeta('token');
let server = onGitHub ? (await getMeta('server')) || '' : '';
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

// ---- talking to the Mac ----
async function call(path, body) {
  let res;
  try {
    res = await fetch(`${server}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw Object.assign(new Error('Can’t reach your Mac. Check that it is awake and that Tailscale is on.'), { offline: true });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw Object.assign(new Error(data?.error || 'Your Mac did not answer properly.'), { status: res.status });
  return data;
}

async function sync() {
  if (!token) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  const used = token;
  try {
    await load();
    const pushed = [...entries.values()].filter((e) => e.pending).slice(0, 1000);
    const known = await getMeta('sync');
    const result = await call('sync', { changes: pushed.map(({ pending, ...e }) => e), since: known?.rev || 0, dbId: known?.dbId || null });
    if (token !== used) return;
    const sent = new Map(pushed.map((e) => [e.id, e.updatedAt]));
    const replaced = known && known.dbId !== result.dbId;   // the Mac has a new database: send it everything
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
    tx.objectStore('meta').put({ dbId: result.dbId, rev: result.rev }, 'sync');
    await new Promise((ok, no) => { tx.oncomplete = ok; tx.onerror = tx.onabort = () => no(tx.error); });
    await load();
    if (replaced || pushed.length === 1000) syncAgain = true;
    render();
    $('status').textContent = 'Saved on your Mac';
  } catch (err) {
    if (err.status === 401 && token === used) {
      token = null;
      await setMeta('token', null);
      showScreen();
      $('signin-error').textContent = err.message;
    } else {
      const waiting = [...entries.values()].filter((e) => e.pending).length;
      $('status').textContent = err.offline
        ? (waiting ? `Mac not reachable. ${waiting} ${waiting === 1 ? 'change is' : 'changes are'} saved here and will sync later.` : 'Mac not reachable. Showing what is saved here.')
        : err.message;
    }
  } finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; sync(); }
  }
}

// ---- drawing ----
function showScreen() {
  $('app').hidden = !token;
  $('signin').hidden = !!token;
  $('server-field').hidden = !onGitHub;
  if (!token) { if ($('editor').open) $('editor').close(); $('server').value = server; hideToast(); }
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
  if (onGitHub) {
    try {
      const url = new URL($('server').value.trim());
      if (url.protocol !== 'https:') throw 0;
      server = url.origin;
    } catch { $('signin-error').textContent = 'Enter your Mac’s address. It starts with https://'; return; }
  }
  button.disabled = true;
  try {
    const result = await call('login', { password: $('password').value });
    token = result.token;
    await setMeta('token', token);
    if (onGitHub) await setMeta('server', server);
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
    ? `${waiting} not yet saved to your Mac will be lost from this device. Sign out anyway?`
    : 'Sign out and remove your entries from this device? They stay on your Mac.')) return;
  await call('logout').catch(() => {});
  token = null;
  const tx = idb.transaction(['entries', 'meta'], 'readwrite');
  tx.objectStore('entries').clear();
  tx.objectStore('meta').delete('token');
  tx.objectStore('meta').delete('sync');
  await new Promise((ok) => { tx.oncomplete = ok; });
  entries.clear();
  render();
  showScreen();
});

$('prev').addEventListener('click', () => goTo(shiftDay(day, -1)));
$('next').addEventListener('click', () => goTo(shiftDay(day, 1)));
$('day-pick').addEventListener('change', (e) => goTo(e.target.value || today()));
$('add').addEventListener('click', () => openEditor());

function wake() {
  if (document.hidden) return;
  if (openedOn !== today()) { if (day === openedOn) day = today(); openedOn = today(); if (token) render(); }
  sync();
}
document.addEventListener('visibilitychange', wake);
addEventListener('online', wake);
setInterval(wake, 60000);

await load();
showScreen();
sync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
