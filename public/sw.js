/* WIYAK Fleet service worker: shows management Updates as phone notifications, even when the app is closed */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) await caches.delete(k);   // the app always loads fresh from the server
  await self.clients.claim();
})()));

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "WIYAK Fleet", {
    body: d.body || "You have a new update from management.",
    icon: "icon-192.png",
    tag: d.tag || "wy-update", renotify: true,
    requireInteraction: !!d.important,          // important updates stay on screen until tapped
    vibrate: d.important ? [300, 120, 300, 120, 300] : [200, 100, 200],
    data: { url: d.url || "/" }
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin).href;
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of open) if (c.url.startsWith(self.location.origin)) { await c.focus(); c.postMessage({ type: "notice" }); return; }
    await self.clients.openWindow(url);   // the update pops up as soon as the app opens
  })());
});
