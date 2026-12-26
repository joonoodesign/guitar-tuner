const VERSION_QUERY = '?v=20261226_12';
const CACHE_NAME = 'guitar-tuner-pwa-v12';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  `./css/style.css${VERSION_QUERY}`,
  `./js/app.js${VERSION_QUERY}`,
  `./js/ui-controls.js${VERSION_QUERY}`,
  `./js/mpm-core.js${VERSION_QUERY}`,
  `./js/spl-meter.js${VERSION_QUERY}`,
  `./js/spectrum-wiener.js${VERSION_QUERY}`,
  `./js/guitar-timbre.js${VERSION_QUERY}`,
  `./js/phase-tracker.js${VERSION_QUERY}`,
  `./js/pitch-worklet.js${VERSION_QUERY}`,
  `./js/pitch-detector.js${VERSION_QUERY}`,
  `./js/pitch-stabilizer.js${VERSION_QUERY}`,
  `./js/audio-engine.js${VERSION_QUERY}`,
  `./js/tuner-canvas.js${VERSION_QUERY}`,
  `./js/headstock-svg.js${VERSION_QUERY}`,
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// 네트워크 우선(HTTP 디스크 캐시 우회) + 오프라인 캐시 폴백 (same-origin만 캐싱)
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then((networkRes) => {
        if (networkRes && networkRes.status === 200) {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return networkRes;
      })
      .catch(() =>
        caches.match(event.request).then((exact) => exact || caches.match(event.request, { ignoreSearch: true }))
      )
  );
});
