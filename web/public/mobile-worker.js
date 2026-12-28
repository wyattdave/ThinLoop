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
  // Serve a complete version of the shell promptly, even on Wi-Fi with no
  // route to the PC. API requests and pairing are always network-only.
  event.respondWith((async () => {
    const cached = await (await caches.open(cacheName)).match(url.pathname);
    return cached ?? fetch(request);
  })());
});
