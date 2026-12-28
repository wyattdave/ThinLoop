const cacheName = 'thinloop-mobile-shell-__SHELL_VERSION__';
const shell = /* SHELL_ROUTES */ [];
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await Promise.all(shell.map(async path => {
      // A pairing redirect is never an offline copy of the workbench.
      const response = await fetch(path, { cache: 'no-store', redirect: 'error' });
      if (!response.ok) throw new Error(`Cannot cache ${path}`);
      await cache.put(path, response);
    }));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await Promise.all((await caches.keys()).filter(key => key.startsWith('thinloop-mobile-shell-') && key !== cacheName)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.search || !shell.includes(url.pathname) ||
      (request.mode === 'navigate' && url.pathname !== '/mobile')) return;
  // Preserve real redirects/401s. Never cache API data, authenticated streams, or pairing pages.
  event.respondWith(fetch(request).catch(async error => {
    const cached = await (await caches.open(cacheName)).match(url.pathname);
    if (!cached) throw error;
    return cached;
  }));
});
