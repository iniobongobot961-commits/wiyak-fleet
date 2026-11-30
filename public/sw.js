// Minimal service worker so the app can be installed on the home screen. Always uses the network (fresh data).
self.addEventListener("install", e => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
