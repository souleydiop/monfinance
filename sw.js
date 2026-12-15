// ═══════════════════════════════════════════════════════════════════════════════
// FINANCE SERVICE WORKER v3.0
// Force clear all old caches on install
// Cache-first + Offline + Background Sync + Periodic Sync + Push + Widgets
// ═══════════════════════════════════════════════════════════════════════════════

const APP_VERSION   = '3.22.0';
const STATIC_CACHE  = `finance-static-v${APP_VERSION}`;
const DATA_CACHE    = `finance-data-v${APP_VERSION}`;
const SYNC_TAG      = 'sync-transactions';
const PERIODIC_TAG  = 'periodic-finance-check';

const STATIC_ASSETS = [
  './',
  './index.html',
  `./assets/utils.js?v=${APP_VERSION}`,   // versionné : index.html (même version) ne peut jamais récupérer un vieux utils.js en cache
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-72.png',
  './icons/icon-96.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  'https://cdn.jsdelivr.net/npm/zod@3.22.4/lib/index.umd.min.js',
  'https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600;0,9..40,700&family=Space+Mono:wght@400;700&display=swap'
];

// ─── INSTALL ──────────────────────────────────────────────────────────────────
self.addEventListener('install', event => {
  console.log(`[SW v${APP_VERSION}] Installing...`);
  // Force immediate activation
  self.skipWaiting();
  event.waitUntil(
    // Delete ALL old caches first
    caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
      .then(() => caches.open(STATIC_CACHE))
      .then(async cache => {
        // Fichiers de l'app : tout ou rien (cohérence). Ressources externes (polices, Zod) : au mieux,
        // sans jamais faire échouer l'installation si un CDN est injoignable.
        const own = STATIC_ASSETS.filter(u => !/^https?:/i.test(u));
        const external = STATIC_ASSETS.filter(u => /^https?:/i.test(u));
        await cache.addAll(own.map(u => new Request(u, { cache: 'no-store' })))
          .catch(e => console.warn('[SW] Pre-cache partial fail:', e));
        await Promise.all(external.map(u => cache.add(new Request(u, { cache: 'no-store' })).catch(() => {})));
      })
  );
});

// ─── ACTIVATE ─────────────────────────────────────────────────────────────────
self.addEventListener('activate', event => {
  console.log(`[SW v${APP_VERSION}] Activating...`);
  event.waitUntil(
    Promise.all([
      // Clean old caches
      caches.keys().then(keys => Promise.all(
        keys.filter(k => k !== STATIC_CACHE && k !== DATA_CACHE)
            .map(k => { console.log('[SW] Removing old cache:', k); return caches.delete(k); })
      )),
      // Register periodic sync
      self.registration.periodicSync
        ? self.registration.periodicSync.register(PERIODIC_TAG, { minInterval: 24 * 60 * 60 * 1000 })
            .then(() => console.log('[SW] Periodic sync registered'))
            .catch(e => console.log('[SW] Periodic sync not available:', e))
        : Promise.resolve(),
      self.clients.claim().then(() => { self.clients.matchAll().then(clients => clients.forEach(c => c.postMessage({type:'RELOAD'}))); })
    ])
  );
});

// ─── FETCH ────────────────────────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== 'GET') return;
  if (url.protocol === 'chrome-extension:') return;
  if (url.protocol === 'blob:') return;

  // Google Fonts → cache-first
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(request, STATIC_CACHE));
    return;
  }

  // Document HTML (l'app elle-même) → network-first : on va toujours chercher
  // la dernière version en ligne d'abord, on ne retombe sur le cache que si
  // hors-ligne. Ça évite d'afficher une version périmée après une mise à jour.
  const isHTML = request.mode === 'navigate'
    || request.destination === 'document'
    || url.pathname.endsWith('.html')
    || url.pathname === '/' || url.pathname.endsWith('/');
  if (isHTML) {
    event.respondWith(networkFirst(request, event));
    return;
  }

  // Code de l'app elle-même (même origine) → network-first, comme le HTML.
  // Ces fichiers changent souvent en même temps que index.html ; les mettre en
  // stale-while-revalidate les faisait rester "un cran derrière" après une
  // mise à jour (symptôme : une fonctionnalité qui "revient en arrière").
  const isOwnScript = url.origin === self.location.origin && url.pathname.endsWith('.js');
  if (isOwnScript) {
    event.respondWith(networkFirst(request, event));
    return;
  }

  // Autres assets tiers (CDN, polices, images, manifest...) → cache-first + rafraîchi en fond
  if (['.js','.css','.png','.svg','.json','.ico','.webp','.woff2'].some(ext => url.pathname.endsWith(ext))) {
    event.respondWith(staleWhileRevalidate(request));
    return;
  }

  // Everything else → network with cache fallback
  event.respondWith(networkWithCacheFallback(request));
});

// ─── CACHE STRATEGIES ─────────────────────────────────────────────────────────
// Réseau d'abord (fraîcheur) mais PLAFONNÉ : si le réseau met plus de NETWORK_TIMEOUT_MS à répondre et qu'une
// copie existe en cache, on la sert sans attendre ; le téléchargement continue en arrière-plan et met le cache à jour.
const NETWORK_TIMEOUT_MS = 2500;
async function networkFirst(request, event) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  const network = fetch(request, { cache: 'no-store' }).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  });
  if (!cached) {                                   // rien en cache : on attend le réseau (premier lancement)
    try { return await network; } catch { return offlinePage(); }
  }
  if (event) event.waitUntil(network.catch(() => {}));      // le rafraîchissement du cache continue même après la réponse
  try {
    const response = await Promise.race([network, new Promise(resolve => setTimeout(() => resolve(null), NETWORK_TIMEOUT_MS))]);
    return response || cached;                     // réseau trop lent → copie en cache
  } catch {
    return cached;                                 // hors ligne → copie en cache
  }
}

async function cacheFirst(request, cacheName = STATIC_CACHE) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch { return offlinePage(); }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  const fetchPromise = fetch(request).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(() => cached);
  return cached || fetchPromise;
}

async function networkWithCacheFallback(request) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch {
    return await cache.match(request) || offlinePage();
  }
}

function offlinePage() {
  return caches.match('./index.html').then(r => r || new Response(
    `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MonFinance — Hors ligne</title>
    <style>*{box-sizing:border-box;margin:0;padding:0}body{background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:20px}
    .icon{font-size:56px;margin-bottom:16px}.title{font-size:22px;font-weight:700;color:#22d3ee;margin-bottom:8px}.sub{color:#475569;font-size:14px;margin-bottom:24px}
    button{background:#22d3ee;color:#0f172a;border:none;padding:12px 28px;border-radius:12px;font-size:15px;font-weight:700;cursor:pointer}</style></head>
    <body><div><div class="icon">💰</div><div class="title">MonFinance</div><div class="sub">Mode hors ligne — vos données locales sont disponibles</div>
    <button onclick="location.reload()">Réessayer</button></div></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  ));
}

// ─── BACKGROUND SYNC ──────────────────────────────────────────────────────────
self.addEventListener('sync', event => {
  console.log('[SW] Background sync event:', event.tag);

  if (event.tag === SYNC_TAG) {
    event.waitUntil(syncPendingTransactions());
  }
  if (event.tag === 'sync-export') {
    event.waitUntil(syncExport());
  }
});

async function syncPendingTransactions() {
  try {
    const clients = await self.clients.matchAll();
    clients.forEach(client => client.postMessage({ type: 'SYNC_COMPLETE', tag: SYNC_TAG }));
    console.log('[SW] Background sync complete');
  } catch (e) {
    console.error('[SW] Sync failed:', e);
    throw e; // Retry
  }
}

async function syncExport() {
  console.log('[SW] Export sync triggered');
}

// ─── PERIODIC BACKGROUND SYNC ─────────────────────────────────────────────────
self.addEventListener('periodicsync', event => {
  console.log('[SW] Periodic sync:', event.tag);

  if (event.tag === PERIODIC_TAG) {
    event.waitUntil(periodicFinanceCheck());
  }
});

async function periodicFinanceCheck() {
  console.log('[SW] Running periodic finance check...');
  try {
    // Notify clients of periodic check
    const clients = await self.clients.matchAll({ includeUncontrolled: true });
    clients.forEach(client => client.postMessage({ type: 'PERIODIC_SYNC', timestamp: Date.now() }));

    // Show notification if no clients focused
    const focused = clients.some(c => c.focused);
    if (!focused && self.registration.showNotification) {
      await self.registration.showNotification('MonFinance 💰', {
        body: 'Pensez à enregistrer vos transactions du jour',
        icon: './icons/icon-192.png',
        badge: './icons/icon-72.png',
        tag: 'periodic-reminder',
        silent: true,
        data: { url: './' }
      });
    }
  } catch (e) {
    console.error('[SW] Periodic check failed:', e);
  }
}

// ─── PUSH NOTIFICATIONS ───────────────────────────────────────────────────────
self.addEventListener('push', event => {
  console.log('[SW] Push received');
  let data = { title: 'MonFinance', body: 'Nouvelle notification', url: './' };
  try { if (event.data) data = { ...data, ...event.data.json() }; } catch {}

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-72.png',
      image: data.image || undefined,
      tag: data.tag || 'monfinance-push',
      renotify: true,
      requireInteraction: data.requireInteraction || false,
      silent: false,
      vibrate: [200, 100, 200],
      actions: [
        { action: 'open',    title: '📊 Ouvrir' },
        { action: 'depense', title: '➖ Dépense' },
        { action: 'dismiss', title: 'Ignorer' }
      ],
      data: { url: data.url, action: data.action }
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const { action } = event;
  const notifData = event.notification.data || {};

  let targetUrl = './';
  if (action === 'depense') targetUrl = './index.html?action=depense';
  else if (action === 'revenu') targetUrl = './index.html?action=revenu';
  else if (notifData.url) targetUrl = notifData.url;

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      const existing = clientList.find(c => c.url.includes('monfinance') || c.url.includes('index.html'));
      if (existing) { existing.focus(); existing.navigate(targetUrl); return; }
      return clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener('notificationclose', event => {
  console.log('[SW] Notification dismissed:', event.notification.tag);
});

// ─── WIDGETS ──────────────────────────────────────────────────────────────────
self.addEventListener('widgetinstall', event => {
  console.log('[SW] Widget installed:', event.widget?.tag);
  event.waitUntil(updateWidget(event.widget));
});

self.addEventListener('widgetuninstall', event => {
  console.log('[SW] Widget uninstalled:', event.widget?.tag);
});

self.addEventListener('widgetresume', event => {
  event.waitUntil(updateWidget(event.widget));
});

async function updateWidget(widget) {
  if (!widget || !self.widgets) return;
  try {
    const payload = JSON.stringify({
      solde: 'Données locales',
      updated: new Date().toLocaleDateString('fr-FR')
    });
    await self.widgets.updateByTag(widget.tag, { data: payload });
  } catch (e) {
    console.log('[SW] Widget update skipped:', e);
  }
}

// ─── MESSAGE HANDLER ──────────────────────────────────────────────────────────
self.addEventListener('message', event => {
  const { data } = event;
  if (!data) return;

  switch (data.type) {
    case 'SKIP_WAITING':
      self.skipWaiting();
      break;

    case 'GET_VERSION':
      event.ports?.[0]?.postMessage({ version: APP_VERSION, cache: STATIC_CACHE });
      break;

    case 'CACHE_URLS':
      if (Array.isArray(data.urls)) {
        caches.open(STATIC_CACHE).then(cache => cache.addAll(data.urls));
      }
      break;

    case 'CLEAR_CACHE':
      caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
        .then(() => event.ports?.[0]?.postMessage({ cleared: true }));
      break;

    case 'REGISTER_SYNC':
      self.registration.sync?.register(SYNC_TAG)
        .then(() => event.ports?.[0]?.postMessage({ registered: true }))
        .catch(e => event.ports?.[0]?.postMessage({ error: e.message }));
      break;

    case 'REQUEST_NOTIFICATION':
      self.registration.showNotification(data.title || 'MonFinance', {
        body: data.body || '',
        icon: './icons/icon-192.png',
        badge: './icons/icon-72.png',
        tag: data.tag || 'manual',
        data: { url: data.url || './' }
      });
      break;

    default:
      console.log('[SW] Unknown message type:', data.type);
  }
});

// ─── ERROR HANDLING ───────────────────────────────────────────────────────────
self.addEventListener('error', event => {
  console.error('[SW] Error:', event.message, event.filename, event.lineno);
});

self.addEventListener('unhandledrejection', event => {
  console.error('[SW] Unhandled rejection:', event.reason);
});

console.log(`[SW] MonFinance Service Worker v${APP_VERSION} loaded`);
