const FALLBACK_ICON = "https://raw.githubusercontent.com/castro343/shadow-X-MD/main/thumbnail/image.jpg";
self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  event.waitUntil(self.registration.showNotification(data.title || "SHADOW X MD", {
    body: data.body || "There's an update waiting for you.",
    icon: FALLBACK_ICON,
    badge: FALLBACK_ICON,
    tag: data.tag || "shadow-pulse",
    renotify: false,
    data: { url: data.url || "/" }
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.location.origin) && "focus" in client) {
        await client.focus();
        if ("navigate" in client) await client.navigate(target);
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
