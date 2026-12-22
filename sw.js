const CACHE_NAME = "oneir-shell-v3";
const SHELL_ASSETS = [
  "./",
  "./styles.css",
  "./app.js",
  "./manifest.json",
  "./icons/apple-touch-icon.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  // Cache instant prelude tracks for 0ms bedroom playback
  if (url.pathname.startsWith("/audio/generated/prelude-instant-")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(event.request);
        if (hit) return hit;
        const resp = await fetch(event.request);
        if (resp.status === 200) cache.put(event.request, resp.clone());
        return resp;
      })
    );
    return;
  }
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/audio/")) return;
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
