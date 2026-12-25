// Entries are saved on this device first, then synced with Supabase.
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { scaleIngredients } from './scale.js';

const $ = (id) => document.getElementById(id);
// Refuse to run inside another website, which could trick you into tapping things.
if (window.top !== window.self) { document.body.replaceChildren(); throw new Error('Not allowed inside another page'); }
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dayKey(new Date());
const nowTime = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const parseDay = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };
const shiftDay = (key, by) => { const d = parseDay(key); d.setDate(d.getDate() + by); return dayKey(d); };
const show = (n) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
const plural = (n, word) => `${show(n)} ${word}${n === 1 ? '' : 's'}`;
const portion = (amount, unit) => unit === 'serving' ? plural(amount, 'serving') : `${show(amount)} ${unit}`;
const newId = () => crypto.randomUUID();

// ---- storage on this device ----
const request = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const opening = indexedDB.open('food-log', 2);
opening.onupgradeneeded = (e) => {
  if (e.oldVersion < 1) {
    opening.result.createObjectStore('entries', { keyPath: 'id' });
    opening.result.createObjectStore('meta');
  }
  opening.result.createObjectStore('recipes', { keyPath: 'id' });
};
const idb = await request(opening);
idb.onversionchange = () => { idb.close(); location.reload(); };
const store = (name, mode = 'readonly') => idb.transaction(name, mode).objectStore(name);
const getMeta = (key) => request(store('meta').get(key));
const setMeta = (key, value) => request(store('meta', 'readwrite').put(value, key));

// ---- state ----
let session = (await getMeta('session')) || null;   // { access, refresh, expiresAt, userId }
const data = { entries: new Map(), recipes: new Map() };
let day = today();
let openedOn = day;      // the calendar day the app last saw, to roll over at midnight
let editing = null;
let syncing = false;
let syncAgain = false;
let halfway = null;      // the password was right, the 2-step code is still needed

async function load() {
  for (const kind of Object.keys(data)) data[kind] = new Map((await request(store(kind).getAll())).map((e) => [e.id, e]));
}
const alive = (kind = 'entries') => [...data[kind].values()].filter((e) => !e.deleted);
const unsynced = () => Object.values(data).reduce((n, map) => n + [...map.values()].filter((e) => e.pending).length, 0);

async function save(item, kind = 'entries') {
  const previous = data[kind].get(item.id);
  // Always move forward, even if this device's clock was wrong earlier.
  const next = { ...item, updatedAt: Math.max(Date.now(), (previous?.updatedAt || 0) + 1), pending: true };
  await request(store(kind, 'readwrite').put(next));
  data[kind].set(next.id, next);
  render();
  sync();
}

// ---- talking to Supabase ----
async function call(path, body, access, method = 'POST') {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, ...(access && { Authorization: `Bearer ${access}` }) },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw Object.assign(new Error('Can’t reach the database. Check your internet connection.'), { offline: true });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = data?.error_code || data?.code;
    const message = code === 'invalid_credentials' ? 'That email or password is not right.'
      : code === 'mfa_verification_failed' ? 'That code is not right, or it just expired. Try the newest one.'
      : code === 'email_not_confirmed' ? 'This account’s email has not been confirmed yet.'
      : res.status === 429 ? 'Too many tries. Wait a few minutes and try again.'
      : res.status === 540 ? 'The Supabase project is paused. Restart it from the Supabase website.'
      : `The database could not save or load right now (error ${res.status}).`;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return data;
}
const secondStep = (user) => user.factors?.find((f) => f.factor_type === 'totp' && f.status === 'verified')?.id || null;
async function checkCode(factor, text, access) {
  const code = text.replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) throw new Error('Enter the 6 numbers of the code.');
  const { id } = await call(`/auth/v1/factors/${factor}/challenge`, {}, access);
  return call(`/auth/v1/factors/${factor}/verify`, { challenge_id: id, code }, access);
}
async function keepSession(data, factor = secondStep(data.user)) {
  session = { factor, access: data.access_token, refresh: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000, userId: data.user.id };
  await setMeta('session', session);
  drawTwoStep();
}
function drawTwoStep() { $('twostep').textContent = `Turn ${session?.factor ? 'off' : 'on'} 2-step sign-in`; }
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

// Sends one kind of thing (entries or recipes) and stores what comes back. False if the account changed meanwhile.
async function syncKind(kind, user) {
  const mark = kind === 'entries' ? 'sync' : `sync-${kind}`;
  const pushed = [...data[kind].values()].filter((e) => e.pending).slice(0, 1000);
  const known = await getMeta(mark);
  const replaced = !!known && known.userId !== user;   // a new account or project: send it everything
  const access = await freshAccess();
  if (session?.userId !== user) return false;
  const result = await call(`/rest/v1/rpc/sync_${kind}`,
    { changes: pushed.map(({ pending, ...e }) => e), since: replaced ? 0 : known?.rev || 0 }, access);
  if (session?.userId !== user) return false;
  const sent = new Map(pushed.map((e) => [e.id, e.updatedAt]));
  const received = new Set(result.entries.map((e) => e.id));

  const tx = idb.transaction([kind, 'meta'], 'readwrite');
  const box = tx.objectStore(kind);
  const current = await request(box.getAll());
  const local = new Map(current.map((e) => [e.id, e]));
  for (const e of result.entries) {
    const mine = local.get(e.id);
    if (mine?.pending && mine.updatedAt !== sent.get(e.id)) continue;  // edited again meanwhile
    box.put({ ...e, pending: false });
  }
  if (replaced) for (const e of current) if (!received.has(e.id)) box.put({ ...e, pending: true });
  tx.objectStore('meta').put({ userId: result.userId, rev: result.rev }, mark);
  await new Promise((ok, no) => { tx.oncomplete = ok; tx.onerror = tx.onabort = () => no(tx.error); });
  if (replaced || pushed.length === 1000) syncAgain = true;
  return true;
}

async function sync() {
  if (!session) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  const user = session.userId;
  try {
    await load();
    for (const kind of Object.keys(data)) if (!await syncKind(kind, user)) return;
    await load();
    render();
    $('status').textContent = 'All changes saved';
  } catch (err) {
    if ((err.signedOut || err.status === 401 || err.status === 403) && session?.userId === user) {
      session = null;
      await setMeta('session', null);
      showScreen();
      $('signin-error').textContent = 'Please sign in again.';
    } else {
      const waiting = unsynced();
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
  if (!session) setLocked(false);
  drawTwoStep();
  $('app').hidden = !session;
  $('signin').hidden = !!session;
  if (!session) { for (const id of ['editor', 'finder', 'recipes', 'two-step']) if ($(id).open) $(id).close(); hideToast(); }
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
    const more = [e.amount && portion(e.amount, e.unit) + (e.unit === 'g' ? ' portion' : ''), e.kind === 'drink' && 'Drink', e.fiber !== null && `${show(e.fiber)} g fiber`, e.protein !== null && `${show(e.protein)} g protein`].filter(Boolean);
    button.append(middle, el('span', 'entry-cal num', e.calories === null ? 'No calories set' : `${show(e.calories)} cal`));
    if (more.length) button.append(el('span', 'entry-more num', more.join(', ')));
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
  $('amount').value = entry?.amount ?? '';
  $('unit').value = entry?.unit || (entry?.kind === 'drink' ? 'ml' : 'g');
  filled = null;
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
  for (const id of ['name', 'amount', ...amounts, 'date', 'time']) $(id).toggleAttribute('aria-invalid', false);
  if (field) { $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
}
// Something you've had before: fill in its numbers, unless you've already typed some.
$('name').addEventListener('change', () => {
  const past = latestByName().get($('name').value.trim().toLowerCase());
  if (editing || !past || ['amount', ...amounts].some((k) => $(k).value.trim())) return;
  for (const k of ['amount', ...amounts]) $(k).value = past[k] ?? '';
  $('entry-form').elements.kind.value = past.kind;
  $('unit').value = past.unit || (past.kind === 'drink' ? 'ml' : 'g');
  filled = past.amount ? past : null;
});
// A different amount of that same food: scale its numbers, until you type your own.
let filled = null;
for (const k of amounts) $(k).addEventListener('input', () => { filled = null; });
$('unit').addEventListener('change', () => { filled = null; });
$('amount').addEventListener('input', () => {
  const amount = readNumber('amount');
  if (!filled || !(amount > 0)) return;
  for (const k of amounts) if (filled[k] != null) $(k).value = Math.round(filled[k] * amount / filled.amount * 10) / 10;
});
for (const radio of $('entry-form').elements.kind) radio.addEventListener('change', () => {
  if (!$('amount').value.trim()) $('unit').value = radio.value === 'drink' ? 'ml' : 'g';
});
// null when empty, NaN when it is not a plain number
function readNumber(id) {
  const text = $(id).value.trim().replace(',', '.');
  return text === '' ? null : /^(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : NaN;
}
$('entry-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (!name) return setError('Give it a name.', 'name');
  const values = {};
  for (const k of ['amount', ...amounts]) {
    values[k] = readNumber(k);
    if (Number.isNaN(values[k])) return setError(`Enter ${k} as a plain number, like 12 or 3.5.`, k);
    if (values[k] > 20000) return setError(`That ${k} number looks too big.`, k);
  }
  if (values.amount === 0) return setError('Enter an amount above 0, or leave it empty.', 'amount');
  values.unit = values.amount === null ? null : $('unit').value;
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

// ---- finding past portions ----
const middle = (list) => { const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const shortDate = (key) => parseDay(key).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function renderFinder() {
  const words = $('q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const from = $('from').value, to = $('to').value;
  const groups = new Map();
  for (const e of alive().sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time))) {
    const key = e.name.toLowerCase();
    if ((from && e.date < from) || (to && e.date > to) || !words.every((w) => key.includes(w))) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const all = [...groups.values()].sort((a, b) => b.length - a.length || a[0].name.localeCompare(b[0].name));
  $('found').textContent = from && to && from > to ? 'The From date is after the To date.'
    : !all.length ? (words.length ? 'No matches in these dates.' : 'Nothing logged in these dates yet.')
    : all.length > 60 ? `Showing 60 of ${all.length} foods. Search to narrow it down.` : `${plural(all.length, 'item')}, most logged first`;
  $('results').replaceChildren(...all.slice(0, 60).map((list) => {
    const li = el('li'), box = el('details'), head = el('summary');
    head.append(el('span', 'result-name', list[0].name));
    for (const unit of ['g', 'ml', 'serving']) {
      const sized = list.filter((e) => e.unit === unit && e.amount);
      if (!sized.length) continue;
      const sizes = sized.map((e) => e.amount), low = Math.min(...sizes), high = Math.max(...sizes);
      const cals = sized.filter((e) => e.calories != null).map((e) => e.calories);
      head.append(el('span', 'result-usual num', `Usually ${portion(middle(sizes), unit)}`));
      const facts = [low !== high && `from ${show(low)} to ${portion(high, unit)}`, cals.length && `about ${show(Math.round(middle(cals)))} cal`, `logged ${plural(sized.length, 'time')}`];
      head.append(el('span', 'result-facts num', facts.filter(Boolean).join(', ')));
    }
    if (!list.some((e) => e.amount)) head.append(el('span', 'result-facts num', `No amount saved, logged ${plural(list.length, 'time')}`));
    const past = el('ul', 'past num');
    past.append(...list.slice(0, 30).map((e) => el('li', '', [shortDate(e.date), e.amount ? portion(e.amount, e.unit) : 'no amount', e.calories != null && `${show(e.calories)} cal`].filter(Boolean).join(', '))));
    if (list.length > 30) past.append(el('li', '', `and ${list.length - 30} earlier`));
    box.append(head, past);
    const recipe = recipeNamed(list[0].name);
    if (recipe) {
      const open = el('button', 'text-btn', 'Open the recipe');
      open.type = 'button';
      open.addEventListener('click', () => { $('finder').close(); openRecipes(recipe); });
      past.before(open);
    }
    li.append(box);
    return li;
  }));
}
$('find').addEventListener('click', async () => {
  const period = (await getMeta('period')) || {};   // the dates you last chose, kept on this device
  $('q').value = '';
  $('from').value = period.from || '';
  $('to').value = period.to || '';
  renderFinder();
  $('finder').showModal();
});
$('finder-close').addEventListener('click', () => $('finder').close());
$('q').addEventListener('input', renderFinder);
for (const id of ['from', 'to']) $(id).addEventListener('change', () => { setMeta('period', { from: $('from').value, to: $('to').value }); renderFinder(); });

// ---- recipes ----
const recipeNamed = (name) => alive('recipes').find((r) => r.name.toLowerCase() === name.toLowerCase());
let recipe = null;       // the one on screen
let usualCount = null;   // how many of it you usually eat, from your log
function showPart(id) {
  for (const part of ['recipe-list', 'recipe-view', 'recipe-form']) $(part).hidden = part !== id;
  $('recipes').scrollTop = 0;
}
function drawRecipeList() {
  const words = $('recipe-q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = alive('recipes').filter((r) => words.every((w) => `${r.name} ${r.ingredients}`.toLowerCase().includes(w)))
    .sort((a, b) => a.name.localeCompare(b.name));
  $('recipe-found').textContent = found.length ? plural(found.length, 'recipe') : words.length ? 'No recipes match.' : 'No recipes yet. Add one to remake it later.';
  $('recipe-results').replaceChildren(...found.map((r) => {
    const button = el('button', 'recipe-row');
    button.type = 'button';
    button.append(el('span', 'result-name', r.name), el('span', 'result-facts num', `Makes ${plural(r.makes, r.servingName)}`));
    button.addEventListener('click', () => openRecipe(r));
    const li = el('li');
    li.append(button);
    return li;
  }));
}
function openRecipes(one) {
  $('recipe-q').value = '';
  drawRecipeList();
  showPart('recipe-list');
  $('recipes').showModal();
  if (one) openRecipe(one);
}
async function openRecipe(r) {
  recipe = r;
  const { from, to } = (await getMeta('period')) || {};
  const counts = alive().filter((e) => e.name.toLowerCase() === r.name.toLowerCase() && e.amount && (!from || e.date >= from) && (!to || e.date <= to))
    .map((e) => e.unit === 'serving' ? e.amount : e.unit === 'g' && r.servingGrams ? e.amount / r.servingGrams : null).filter(Boolean);
  usualCount = counts.length ? Math.round(middle(counts) * 100) / 100 : null;
  $('recipe-name').textContent = r.name;
  $('recipe-each').textContent = [`One ${r.servingName}`, r.servingGrams && `${show(r.servingGrams)} g`, r.calories != null && `${show(r.calories)} cal`,
    r.protein != null && `${show(r.protein)} g protein`, r.fiber != null && `${show(r.fiber)} g fiber`].filter(Boolean).join(', ').replace(', ', ': ');
  $('recipe-usual').textContent = usualCount ? `Your usual portion: ${countText(usualCount)}${r.servingGrams ? `, ${show(usualCount * r.servingGrams)} g` : ''}` : '';
  $('make-label').textContent = `How many ${r.servingName}s to make?`;
  $('steps-title').hidden = !r.steps.trim();
  $('recipe-steps').replaceChildren(...r.steps.split('\n').map((l) => l.replace(/^\s*(?:\d+[.)]|[-•*])\s+/, '').trim()).filter(Boolean).map((l) => el('li', '', l)));
  $('notes-title').hidden = !r.notes.trim();
  $('recipe-notes').textContent = r.notes;
  setMake(r.makes);
  showPart('recipe-view');
}
const countText = (n) => `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${recipe.servingName}${n === 1 ? '' : 's'}`;
function setMake(n) { $('make').value = n; drawMake(); }
function drawMake() {
  const wanted = readNumber('make');
  const good = wanted > 0 && wanted <= 1000;
  const quick = [[recipe.makes, `Full recipe (${show(recipe.makes)})`]];
  if (usualCount) quick.push([usualCount, 'My usual portion'], [usualCount * 2, '2 portions'], [usualCount * 4, '4 portions']);
  $('make-quick').replaceChildren(...quick.map(([n, label]) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(n === wanted));
    b.addEventListener('click', () => setMake(n));
    return b;
  }));
  $('make-total').textContent = !good ? 'Enter a number above 0, like 4 or 1.5.'
    : [countText(wanted), recipe.servingGrams && `${show(Math.round(wanted * recipe.servingGrams))} g in total`, recipe.calories != null && `${show(Math.round(wanted * recipe.calories))} cal in total`].filter(Boolean).join(', ');
  if (!good) return;
  $('recipe-ingredients').replaceChildren(...scaleIngredients(recipe.ingredients, recipe.makes, wanted).map((line) => {
    if (line.heading) return el('li', 'part', line.heading);
    const li = el('li');
    if (line.amount) li.append(el('strong', '', line.amount));
    li.append(line.text);
    return li;
  }));
}
$('make').addEventListener('input', drawMake);
$('open-recipes').addEventListener('click', () => openRecipes());
for (const id of ['recipes-close', 'recipe-exit']) $(id).addEventListener('click', () => $('recipes').close());
$('recipe-back').addEventListener('click', () => { drawRecipeList(); showPart('recipe-list'); });
$('recipe-q').addEventListener('input', drawRecipeList);
$('recipes').addEventListener('cancel', (e) => { if (!$('recipe-form').hidden) e.preventDefault(); });   // Esc must not lose a typed recipe
$('recipe-log').addEventListener('click', () => {
  $('recipes').close();
  openEditor();
  $('name').value = recipe.name;
  $('unit').value = recipe.servingGrams ? 'g' : 'serving';
  // One serving is the base; the amount below then scales its numbers.
  filled = { ...recipe, amount: recipe.servingGrams || 1 };
  $('amount').value = Math.round((usualCount || 1) * filled.amount * 10) / 10;
  $('amount').dispatchEvent(new Event('input'));
  $('amount').focus();
});

const recipeNumbers = { makes: 'how many it makes', servingGrams: 'the grams', calories: 'the calories', fiber: 'the fiber', protein: 'the protein' };
const recipeTexts = ['name', 'servingName', 'ingredients', 'steps', 'notes'];
function editRecipe(r) {
  recipe = r;
  $('recipe-form-title').textContent = r ? 'Edit recipe' : 'Add a recipe';
  for (const k of [...recipeTexts, ...Object.keys(recipeNumbers)]) $(`r-${k}`).value = r?.[k] ?? '';
  $('known').replaceChildren(...[...latestByName().values()].slice(-300).reverse().map((e) => { const o = el('option'); o.value = e.name; return o; }));
  $('recipe-delete').hidden = !r;
  $('recipe-error').textContent = '';
  showPart('recipe-form');
}
$('recipe-new').addEventListener('click', () => editRecipe(null));
$('recipe-edit').addEventListener('click', () => editRecipe(recipe));
for (const id of ['recipe-cancel', 'recipe-form-cancel']) $(id).addEventListener('click', () => { if (recipe) openRecipe(recipe); else showPart('recipe-list'); });
$('recipe-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const fail = (message, id) => { $('recipe-error').textContent = message; $(id).focus(); };
  const next = { id: recipe?.id || newId(), deleted: false };
  for (const k of recipeTexts) next[k] = $(`r-${k}`).value.trim();
  next.servingName ||= 'serving';
  if (!next.name) return fail('Give it a name.', 'r-name');
  for (const [k, words] of Object.entries(recipeNumbers)) {
    next[k] = readNumber(`r-${k}`);
    if (Number.isNaN(next[k]) || next[k] > 20000) return fail(`Enter ${words} as a plain number, like 12 or 3.5.`, `r-${k}`);
  }
  if (!(next.makes > 0 && next.makes <= 1000)) return fail('Enter how many it makes, from 1 to 1000.', 'r-makes');
  if (next.servingGrams === 0) next.servingGrams = null;
  if (!next.ingredients) return fail('Add at least one ingredient.', 'r-ingredients');
  try { await save(next, 'recipes'); } catch { return fail('This device could not save the recipe. Check its free storage.', 'r-name'); }
  openRecipe(next);
});
$('recipe-delete').addEventListener('click', async () => {
  const old = recipe;
  await save({ ...old, deleted: true }, 'recipes');
  $('recipes').close();
  showToast(`Deleted ${old.name}`, () => save({ ...old, deleted: false }, 'recipes'));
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

// ---- Face ID or Touch ID ----
// A lock on this device's screen: you stay signed in, and the phone checks that it is you.
const faceName = /iPhone/.test(navigator.userAgent) ? 'Face ID' : /Mac/.test(navigator.userAgent) ? 'Touch ID' : 'device unlock';
const LOCK_AFTER_MS = 60000;
let lockKey = (await getMeta('lock')) || null;   // id of the key this device made for the lock
let locked = false;
let hiddenAt = 0;
let asking = false;
function setLocked(on) {
  locked = on;
  document.body.classList.toggle('locked', on);
  $('lock').hidden = !on;
  $('lock-error').textContent = '';
}
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
// Bit 3 of the flags says the phone really checked the face, finger or passcode.
const wasVerified = (authData) => (new Uint8Array(authData)[32] & 4) !== 0;
async function unlock(quiet) {
  if (asking || !locked) return;
  asking = true;
  $('lock-error').textContent = '';
  try {
    const result = await navigator.credentials.get({ publicKey: {
      challenge: randomBytes(32), userVerification: 'required', timeout: 60000,
      allowCredentials: [{ type: 'public-key', id: lockKey, transports: ['internal'] }],
    } });
    if (!wasVerified(result.response.authenticatorData)) throw new Error('not verified');
    setLocked(false);
  } catch {
    if (!quiet) $('lock-error').textContent = `${faceName} did not work. Try again, or use your password.`;
  } finally { asking = false; }
}
const canUseFace = !!window.PublicKeyCredential;
let offerFace = canUseFace && !(await getMeta('noFaceOffer'));
function drawFaceButton() {
  $('faceid').textContent = `${lockKey ? 'Turn off' : 'Use'} ${faceName}`;
  $('faceid').hidden = !canUseFace;
  $('face-offer').hidden = !offerFace || !!lockKey;
}
$('face-offer-text').textContent = `Open your food log with ${faceName} next time?`;
$('face-yes').textContent = `Turn on ${faceName}`;
$('face-yes').addEventListener('click', () => $('faceid').click());
$('face-no').addEventListener('click', () => { offerFace = false; setMeta('noFaceOffer', true); drawFaceButton(); });
$('unlock').textContent = `Unlock with ${faceName}`;
$('unlock').addEventListener('click', () => unlock(false));
$('use-password').addEventListener('click', async () => {
  // Signs out here but keeps entries that have not synced. Face ID can be turned on again afterwards.
  const old = session;
  session = null;
  lockKey = null;
  await Promise.all([setMeta('session', null), setMeta('lock', null)]);
  drawFaceButton();
  showScreen();
  $('email').focus();
  call('/auth/v1/logout?scope=local', {}, old.access).catch(() => {});
});
$('faceid').addEventListener('click', async () => {
  if (lockKey) {
    if (!confirm(`Turn off ${faceName}? Anyone who can open your phone could then open your food log.`)) return;
    lockKey = null;
    await setMeta('lock', null);
    return drawFaceButton();
  }
  try {
    const made = await navigator.credentials.create({ publicKey: {
      challenge: randomBytes(32), rp: { name: 'Food log' },
      user: { id: randomBytes(16), name: 'Food log', displayName: 'Food log' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      timeout: 60000,
    } });
    await setMeta('lock', made.rawId);
    lockKey = made.rawId;
    $('status').textContent = `${faceName} is on`;
  } catch (err) {
    alert(err.name === 'NotAllowedError' ? `${faceName} was not turned on. Try again and accept the prompt.`
      : `${faceName} could not be turned on here (${err.name}).`);
  }
  drawFaceButton();
});
drawFaceButton();

// ---- signing in and out ----
function showPassword(on) {
  $('password').type = on ? 'text' : 'password';
  $('show-password').textContent = on ? 'Hide' : 'Show';
  $('show-password').setAttribute('aria-label', on ? 'Hide password' : 'Show password');
}
$('show-password').addEventListener('click', () => { showPassword($('password').type === 'password'); $('password').focus(); });
$('signin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showPassword(false);
  const button = $('signin-form').querySelector('[type=submit]');
  $('signin-error').textContent = '';
  if (!SUPABASE_URL) { $('signin-error').textContent = 'The app is not connected to its database yet.'; return; }
  button.disabled = true;
  try {
    const data = await call('/auth/v1/token?grant_type=password', { email: $('email').value.trim(), password: $('password').value });
    $('password').value = '';
    const factor = secondStep(data.user);
    if (factor) return askForCode({ factor, access: data.access_token });   // nothing is kept or shown until the code is right
    await keepSession(data);
    enter();
  } catch (err) { $('signin-error').textContent = err.message; }
  finally { button.disabled = false; }
});
function enter() {
  day = openedOn = today();
  $('status').textContent = '';
  showScreen();
  navigator.storage?.persist?.();
  sync();
}
function askForCode(next) {
  halfway = next;
  $('signin-form').hidden = !!next;
  $('code-form').hidden = !next;
  $('code').value = $('code-error').textContent = '';
  $(next ? 'code' : 'email').focus();
}
$('code-back').addEventListener('click', () => askForCode(null));
$('code-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('code-form').querySelector('[type=submit]');
  $('code-error').textContent = '';
  button.disabled = true;
  try {
    const { factor, access } = halfway;
    await keepSession(await checkCode(factor, $('code').value, access), factor);
    askForCode(null);
    enter();
  } catch (err) { $('code-error').textContent = err.status === 401 ? 'That took too long. Tap Start over.' : err.message; $('code').select(); }
  finally { button.disabled = false; }
});

// ---- turning 2-step sign-in on and off ----
let setup = null;   // { id, secret } while turning it on
$('twostep').addEventListener('click', async () => {
  $('twostep').disabled = true;
  try {
    const access = await freshAccess();
    if (session.factor) {
      if (!confirm('Turn off 2-step sign-in? Your password alone would then open your food log.')) return;
      await call(`/auth/v1/factors/${session.factor}`, null, access, 'DELETE');
      session = { ...session, factor: null };
      await setMeta('session', session);
      drawTwoStep();
      $('status').textContent = '2-step sign-in is off';
      return;
    }
    // Clear away earlier attempts that were never finished.
    const { factors = [] } = await call('/auth/v1/user', null, access, 'GET');
    for (const f of factors) if (f.status !== 'verified') await call(`/auth/v1/factors/${f.id}`, null, access, 'DELETE');
    const made = await call('/auth/v1/factors', { factor_type: 'totp', friendly_name: 'Food log', issuer: 'Food log' }, access);
    setup = { id: made.id, secret: made.totp.secret };
    $('two-step-link').href = made.totp.uri.startsWith('otpauth://') ? made.totp.uri : '#';
    $('two-step-copy').textContent = 'Copy the setup key instead';
    $('two-step-code').value = $('two-step-error').textContent = '';
    $('two-step').showModal();
  } catch (err) { $('status').textContent = err.message; }
  finally { $('twostep').disabled = false; }
});
$('two-step-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(setup.secret); $('two-step-copy').textContent = 'Setup key copied'; }
  catch { $('two-step-copy').textContent = setup.secret; }
});
$('two-step-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('two-step-form').querySelector('[type=submit]');
  $('two-step-error').textContent = '';
  button.disabled = true;
  try {
    const { id } = setup;
    await keepSession(await checkCode(id, $('two-step-code').value, await freshAccess()), id);
    $('two-step').close();
    $('status').textContent = '2-step sign-in is on';
  } catch (err) { $('two-step-error').textContent = err.message; $('two-step-code').select(); }
  finally { button.disabled = false; }
});
$('two-step-cancel').addEventListener('click', () => $('two-step').close());
$('two-step').addEventListener('close', () => { setup = null; $('two-step-link').removeAttribute('href'); });

$('signout').addEventListener('click', async () => {
  const waiting = unsynced();
  if (!confirm(waiting
    ? `${waiting} not yet synced will be lost from this device. Sign out anyway?`
    : 'Sign out and remove your entries from this device? They stay in your account.')) return;
  await freshAccess().then((access) => call('/auth/v1/logout?scope=local', {}, access)).catch(() => {});
  session = null;
  const tx = idb.transaction(['entries', 'recipes', 'meta'], 'readwrite');
  tx.objectStore('entries').clear();
  tx.objectStore('recipes').clear();
  tx.objectStore('meta').delete('sync-recipes');
  tx.objectStore('meta').delete('session');
  tx.objectStore('meta').delete('sync');
  tx.objectStore('meta').delete('period');
  tx.objectStore('meta').delete('lock');
  lockKey = null;
  drawFaceButton();
  await new Promise((ok) => { tx.oncomplete = ok; });
  data.entries.clear();
  data.recipes.clear();
  render();
  showScreen();
});

// ---- a copy to keep: opens in Numbers or Excel ----
$('download').addEventListener('click', async () => {
  const cell = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
  const rows = alive().sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))
    .map((e) => [e.date, e.time, e.kind, e.name, e.amount, e.unit, e.calories, e.fiber, e.protein].map(cell).join(','));
  const text = '\ufeff' + ['Date,Time,Type,Name,Amount,Unit,Calories,Fiber (g),Protein (g)', ...rows].join('\r\n');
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
  if (document.hidden) { hiddenAt ||= Date.now(); return; }
  if (hiddenAt && session && lockKey && !asking && !locked && Date.now() - hiddenAt > LOCK_AFTER_MS) {
    setLocked(true);
    unlock(true);
  }
  hiddenAt = 0;
  updates?.update().catch(() => {});
  useNewVersion();
  if (openedOn !== today()) { if (day === openedOn) day = today(); openedOn = today(); if (session) render(); }
  sync();
}
document.addEventListener('visibilitychange', wake);
addEventListener('online', wake);
setInterval(wake, 60000);

// ---- new versions ----
let updates = null;
let newVersion = false;
// Restart into the new version, but never while something is being typed.
function useNewVersion() {
  const busy = $('editor').open || $('finder').open || $('recipes').open || $('two-step').open || halfway || asking || (!session && ($('email').value || $('password').value));
  if (newVersion && !busy) location.reload();
}
if ('serviceWorker' in navigator) {
  const updating = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating) { newVersion = true; useNewVersion(); } });
  navigator.serviceWorker.register('sw.js').then((r) => { updates = r; }).catch(() => {});
}
for (const id of ['editor', 'finder', 'recipes', 'two-step']) $(id).addEventListener('close', useNewVersion);
const VERSION = 'Version 10';
$('version').textContent = VERSION;
$('update').addEventListener('click', async () => {
  $('update').disabled = true;
  $('version').textContent = 'Checking…';
  try {
    if (!updates) return location.reload();
    await updates.update();
    if (updates.installing || updates.waiting || newVersion) {
      $('version').textContent = 'Updating, this can take half a minute…';
      setTimeout(() => location.reload(), 40000);   // normally restarts sooner, once the new version is ready
      return;
    }
    $('version').textContent = `${VERSION}, up to date`;
  } catch { $('version').textContent = `${VERSION}. Could not check. Are you online?`; }
  $('update').disabled = false;
});

await load();
if (session && lockKey) setLocked(true);
showScreen();
unlock(true);   // some phones only ask after a tap, so the button stays
sync();
