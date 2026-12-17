/**
 * sw.js — tFlat PWA service worker.
 * Uygulama kabuğunu önbelleğe alır; çevrimdışı açılışı destekler.
 * Kullanıcı verisi (IndexedDB) burada değil, cihazda kalıcı olarak saklanır.
 */

const VERSION = 'tflat-v6';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './styles/app.css',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './src/app.js',
  './src/core/camera-guard.js',
  './src/core/dewarp-engine.js',
  './src/core/ocr-indexer.js',
  './src/core/vault-store.js',
  './src/core/pdf-exporter.js',
  './src/core/annotator.js',
  './src/ui/studio.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // Her öğeyi ayrı önbelleğe al: tek bir dosya aksarsa kurulum yine tamamlansın.
      await Promise.all(
        APP_SHELL.map(async (asset) => {
          try {
            const response = await fetch(asset, { cache: 'reload' });
            if (response && response.ok) await cache.put(asset, response);
          } catch (error) {
            // çevrimdışı kurulumda eksik kalan öğe sonraki istekte yakalanır
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      // index.html her zaman kabuktan gelsin
      if (request.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response && response.ok && response.type === 'basic') {
          cache.put(request, response.clone());
        }
        return response;
      } catch (error) {
        if (request.mode === 'navigate') {
          const fallback = await cache.match('./index.html');
          if (fallback) return fallback;
        }
        throw error;
      }
    })(),
  );
});
