self.addEventListener('push', (event) => {
  if (!event.data) return;
  try {
    const notice = event.data.json();
    if (!notice || typeof notice.title !== 'string' || typeof notice.body !== 'string') return;
    const target = notice.url === '/announcements' ? '/announcements' : '/learner';
    event.waitUntil(self.registration.showNotification(notice.title, {
      body: notice.body,
      icon: '/pwa-icon-192.png',
      badge: '/pwa-icon-192.png',
      tag: notice.tag,
      data: { target },
    }));
  } catch {
    // Ignore malformed messages.
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = event.notification.data?.target === '/announcements' ? '/announcements' : '/learner';
  event.waitUntil((async () => {
    const target = new URL(path, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => client.url === target);
    if (existing) return existing.focus();
    return self.clients.openWindow(target);
  })());
});
