// Service worker: receives push messages and shows them. It deliberately caches nothing,
// so the trading page is never served stale.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch {
        data = { body: event.data ? event.data.text() : '' };
    }
    // iOS revokes the subscription if a push arrives without showing a notification, so always show one.
    event.waitUntil(
        self.registration.showNotification(data.title || 'Schwab Terminal', {
            body: data.body || '',
            tag: data.tag || undefined,
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png',
            data: { url: data.url || '/' },
        }),
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const url = event.notification.data?.url || '/';
    event.waitUntil(
        (async () => {
            const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            for (const client of windows) {
                if ('focus' in client) return client.focus();
            }
            return self.clients.openWindow(url);
        })(),
    );
});
