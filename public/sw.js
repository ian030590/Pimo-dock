function allowedRoute(url) {
  return url === '/#bible' || url === '/#approvals' || /^\/#agents\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(url);
}

self.addEventListener('push', event => {
  const { title, body, url } = event.data.json();
  if (!allowedRoute(url)) return;
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(Date.now());
  event.waitUntil((async () => {
    if (url === '/#approvals' && self.registration.getNotifications) {
      const previous = await self.registration.getNotifications({tag:'approvals'}).catch(() => []);
      for (const notification of previous) notification.close();
    }
    await self.registration.showNotification(title, {
      body, tag: url === '/#bible' ? 'bible-' + day : url.slice(2), icon: '/icon-192.png', data: { url }
    });
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url;
  if (!allowedRoute(url)) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find(win => new URL(win.url).origin === self.location.origin);
    if (client) {
      const navigated = await client.navigate(url).catch(() => null);
      if (navigated) return navigated.focus();
    }
    return self.clients.openWindow(url);
  })());
});
