const CACHE = 'finora-shell-v1';
self.addEventListener('install', event => { self.skipWaiting(); event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['/','/manifest.json','/icon-192.png']))); });
self.addEventListener('activate', event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') event.respondWith(fetch(request).then(response => { if (response.ok) caches.open(CACHE).then(cache => cache.put('/', response.clone())); return response; }).catch(() => caches.match('/')));
});
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'Lembrete Finora', body: event.data?.text() || 'Você tem uma conta próxima do vencimento.' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Lembrete Finora', { body: data.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: data.tag || 'finora-reminder', data: { url: data.url || '/' }, vibrate: [120, 60, 120] }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
    const match = clients.find(client => new URL(client.url).origin === new URL(target).origin);
    if (match) return match.focus().then(client => client.navigate(target));
    return self.clients.openWindow(target);
  }));
});
