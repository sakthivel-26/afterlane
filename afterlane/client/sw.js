const CACHE_NAME = 'afterlane-app-v23';

const FALLBACK_ASSETS = [
  '/',
  '/index.html',
  '/style.css',
  '/game.css',
  '/touch.css',
  '/main.js',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/socket.io/socket.io.js',
];

async function precacheApp() {
  const cache = await caches.open(CACHE_NAME);
  let list = FALLBACK_ASSETS;
  try {
    const res = await fetch('/offline-assets.json', { cache: 'no-store' });
    if (res.ok) {
      const parsed = await res.json();
      if (Array.isArray(parsed) && parsed.length) list = parsed;
    }
  } catch { /* Use fallback asset list when offline during SW install. */ }

  await Promise.allSettled(
    list.map(async path => {
      try {
        const res = await fetch(path, { cache: 'no-cache' });
        if (res.ok) await cache.put(path, res);
      } catch { /* Individual optional asset miss should not block SW install. */ }
    })
  );
}

self.addEventListener('install', event => {
  event.waitUntil(precacheApp().then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(k => k.startsWith('afterlane-app-') && k !== CACHE_NAME)
        .map(k => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

function shouldBypass(url, request) {
  if (request.method !== 'GET') return true;
  if (url.origin !== self.location.origin) return true;
  const p = url.pathname;
  if (p === '/healthz' || p === '/model-versions.json' || p === '/offline-assets.json' || p === '/apk-info.json' || p === '/multiplayer-config.json' || p === '/firebase-config.json') return true;
  if (p.endsWith('.apk')) return true;
  if (p.startsWith('/models/')) return true; // Handled by model-cache.js (CacheStorage + IndexedDB).
  if (p.startsWith('/socket.io/') && p !== '/socket.io/socket.io.js') return true;
  if (url.searchParams.has('EIO')) return true;
  return false;
}

function cacheKeyFor(url) {
  if (url.pathname === '/download' || url.pathname === '/download.html') return '/download.html';
  if (url.pathname === '/') return '/';
  return url.pathname;
}

async function networkFirstWithFallback(event, url, timeoutMs = 2500) {
  const { request } = event;
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKeyFor(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const live = await fetch(request, { cache: 'no-cache', signal: ctrl.signal });
    clearTimeout(timer);
    if (live && live.ok && live.type === 'basic') {
      await cache.put(key, live.clone());
      return live;
    }
  } catch {
    clearTimeout(timer);
  }
  const cached = await cache.match(key)
    || (request.mode === 'navigate' ? (await cache.match('/') || await cache.match('/index.html')) : null);
  if (cached) return cached;
  return new Response('Offline', { status: 503, statusText: 'Offline' });
}

async function offlineFirst(event, url) {
  const { request } = event;
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKeyFor(url);
  const cached = await cache.match(key);

  const networkRefresh = fetch(request, { cache: 'no-cache' })
    .then(res => {
      if (res && res.ok && res.type === 'basic') {
        return cache.put(key, res.clone()).then(() => res);
      }
      return res;
    })
    .catch(() => null);

  if (cached) {
    event.waitUntil(networkRefresh);
    return cached;
  }

  const live = await networkRefresh;
  if (live) return live;

  if (request.mode === 'navigate') {
    const shell = await cache.match('/') || await cache.match('/index.html');
    if (shell) return shell;
  }
  return new Response('Offline', { status: 503, statusText: 'Offline' });
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (shouldBypass(url, event.request)) return;
  const isAppShell = !url.pathname.startsWith('/three/') && !url.pathname.startsWith('/socket.io/');
  if (event.request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html' || (isAppShell && (url.pathname.endsWith('.js') || url.pathname.endsWith('.css')))) {
    event.respondWith(networkFirstWithFallback(event, url));
    return;
  }
  event.respondWith(offlineFirst(event, url));
});
