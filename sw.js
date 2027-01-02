// A shell only. No scheduling, notifications, data caching, skipWaiting or forced reloads.
const CACHE_PREFIX = `reading-endurance:${self.registration.scope}:`;
const CACHE = `${CACHE_PREFIX}v40`;
const SHELL = ['./', './index.html', './style.css', './app.js', './core.js',
  './manifest.webmanifest', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png'];
const urls = SHELL.map(path => new URL(path, self.registration.scope).href);
async function cacheShell() {
  const cache = await caches.open(CACHE);
  const requests = urls.map(url => new Request(url, { cache: 'no-cache' }));
  await cache.addAll(requests);
}
self.addEventListener('install', event => {
  event.waitUntil(cacheShell());
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE).map(key => caches.delete(key)))));
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || !urls.includes(event.request.url)) return;
  event.respondWith(caches.open(CACHE).then(async cache =>
    (await cache.match(event.request)) || fetch(event.request)));
});
self.addEventListener('message', event => {
  const port = event.ports[0];
  if (!port || !['check-shell', 'repair-shell'].includes(event.data)) return;
  event.waitUntil((async () => {
    if (event.data === 'repair-shell') await cacheShell();
    const responses = await Promise.all(urls.map(url => caches.match(url, { cacheName: CACHE })));
    port.postMessage(responses.every(Boolean));
  })().catch(() => port.postMessage(null)));
});
