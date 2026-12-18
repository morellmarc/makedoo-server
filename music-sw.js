// Makedoo Music — garde la page en mémoire pour qu'elle s'ouvre sans réseau (portée limitée à /music.html).
const C = 'music-page-v1';
self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.add('music.html')).then(() => self.skipWaiting()).catch(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || !/\/music\.html$/.test(u.pathname)) return;
  const fromNet = fetch(e.request).then(r => {
    if (r && r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put('music.html', cp)); }
    return r;
  });
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('lent')), 4000));
  e.respondWith(Promise.race([fromNet, timeout]).catch(() => caches.match('music.html').then(r => r || fromNet)));
});
