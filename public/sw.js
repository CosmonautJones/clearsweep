/* Network-backed job data must always reflect the current account. */
const CACHE = "clearsweep-offline-v2";
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.add("/offline.html")).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith("clearsweep-") && key !== CACHE).map(key => caches.delete(key))
  )).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.mode !== "navigate" || req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(fetch(req).catch(async () => (await caches.match("/offline.html")) || Response.error()));
});

/* Web push. Payload: {title, body, url, tag?}. Only same-origin URLs are ever opened. */
function sameOriginUrl(value) {
  try {
    const url = new URL(typeof value === "string" && value ? value : "/", self.location.origin);
    return url.origin === self.location.origin ? url.href : self.location.origin + "/";
  } catch {
    return self.location.origin + "/";
  }
}
self.addEventListener("push", event => {
  let data = {};
  try {
    data = (event.data && event.data.json()) || {};
  } catch {
    data = {};
  }
  const title = typeof data.title === "string" && data.title.trim() ? data.title.slice(0, 120) : "ClearSweep";
  const options = {
    body: typeof data.body === "string" ? data.body.slice(0, 300) : "",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { url: sameOriginUrl(data.url) },
  };
  if (typeof data.tag === "string" && data.tag) options.tag = data.tag.slice(0, 64);
  event.waitUntil(self.registration.showNotification(title, options));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = sameOriginUrl(event.notification.data && event.notification.data.url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open =
      windows.find(client => client.url === url) ||
      windows.find(client => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
    if (open) {
      try {
        if (open.url !== url && "navigate" in open) await open.navigate(url);
        await open.focus();
        return;
      } catch {
        /* fall through to a new window */
      }
    }
    await self.clients.openWindow(url);
  })());
});
