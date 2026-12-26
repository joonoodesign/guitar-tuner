const CACHE_NAME = 'guitar-tuner-pwa-v11';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/ui-controls.js',
  './js/mpm-core.js',
  './js/spl-meter.js',
  './js/phase-tracker.js',
  './js/pitch-worklet.js',
  './js/pitch-detector.js',
  './js/pitch-stabilizer.js',
  './js/audio-engine.js',
  './js/tuner-canvas.js',
  './js/headstock-svg.js',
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
