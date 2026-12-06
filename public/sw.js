self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (_) { data = { title: 'StreamFlix', body: event.data?.text?.() || 'Novo lançamento disponível!' }; }

  const title = data.title || 'Já disponível no StreamFlix!';
  const options = {
    body: data.body || 'Clique para assistir agora.',
    icon: data.icon || '/favicon.ico',
    badge: data.badge || data.icon || '/favicon.ico',
    tag: data.tag || 'streamflix-release',
    renotify: false,
    data: { url: data.url || '/agenda' }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = event.notification.data?.url || '/agenda';
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus().then(() => (client.navigate ? client.navigate(targetUrl) : undefined));
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
