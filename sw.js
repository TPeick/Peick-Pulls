// ============================================================
//  PEICK PULLS – offline helper (service worker)
//  Keeps the site's files and card pictures on the device so the app
//  opens fast and still works with bad signal. Change VERSION when you
//  upload new files if you want everyone to get them straight away.
// ============================================================
const VERSION = "pp-2026-12-10b";
const SHELL = ["./", "index.html", "css/style.css", "js/config.js", "js/data-shops.js", "js/data-set-names.js", "js/app.js",
  "manifest.json", "icons/icon-192.png", "icons/icon-512.png", "privacy.html"];
const IMG_CACHE = "pp-images", DATA_CACHE = "pp-data", MAX_IMAGES = 400;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("pp-2") && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

async function trim(name, max) {
  const c = await caches.open(name), keys = await c.keys();
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // never touch sign-in / database / price services
  if (/supabase\.co$|supabase\.in$/.test(url.hostname) || url.hostname === "api.pokemontcg.io") return;

  // the site's own files: network first (so updates show), saved copy when offline.
  // "no-cache" asks GitHub whether the file changed, so a new upload shows straight away
  // instead of after the browser's 10-minute cache.
  if (url.origin === location.origin) {
    e.respondWith(fetch(req.url, { cache: "no-cache", credentials: "same-origin" }).then((res) => {
      if (res.redirected && req.mode === "navigate") return fetch(req); // let the browser follow redirects itself
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
    return;
  }
  // card pictures: saved copy first, then the network
  if (req.destination === "image") {
    e.respondWith(caches.open(IMG_CACHE).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === "opaque") { c.put(req, res.clone()); trim(IMG_CACHE, MAX_IMAGES); }
      return res;
    }).catch(() => fetch(req)));
    return;
  }
  // card database answers: network first, saved copy when offline
  if (url.hostname === "api.tcgdex.net" || url.hostname === "pokeapi.co") {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(DATA_CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req)));
  }
});
