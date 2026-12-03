// Service Worker: muestra el push del sistema aunque el navegador esté minimizado.
self.addEventListener('push', (event) => {
  let data = { title: '🎫 Tu turno', body: 'Revisa tu turno.' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {}
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag || 'turno',
      requireInteraction: true, // no se esconde solo
      vibrate: [600, 250, 600, 250, 1000], // vibración a nivel sistema (Android)
      data: { url: '/ticket.html' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/ticket.html';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if (w.url.includes('ticket.html')) return w.focus();
      }
      return clients.openWindow(url);
    })
  );
});

