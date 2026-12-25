// Change the number in CACHE with every release: that is what tells phones to update.
// Keeps a copy of the app itself (never your entries) so it opens without a connection.
const CACHE = 'food-log-10';
const FILES = ['./', 'app.js', 'config.js', 'scale.js', 'style.css', 'tokens.css', 'base.css', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
const OWN = new Set(FILES.map((f) => new URL(f, location.href).href));
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('food-log-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || !OWN.has(url.origin + url.pathname)) return;   // only the app's own files
  // Open instantly from the copy, and refresh the copy for next time.
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const saved = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request.url, { cache: 'no-cache' }).then((res) => { if (res.ok) cache.put(e.request, res.clone()); return res; });
    if (!saved) return fresh;
    e.waitUntil(fresh.catch(() => {}));
    return saved;
  }));
});
