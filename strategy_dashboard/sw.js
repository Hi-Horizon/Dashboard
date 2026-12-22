// ─── OFFLINE SUPPORT (service worker) ────────────────────────────────────────
// Works when the page is served from https or localhost (not from file://).
//
//   App files (same site)     network first, the saved copy when offline. So an
//                             update is picked up as soon as there is a connection.
//   Map tiles (OpenStreetMap) the tiles you have looked at are kept and used
//                             offline. Expired tiles are refreshed in the background
//                             when online. Nothing is downloaded in bulk (not allowed
//                             by the OpenStreetMap tile policy): look at the race area
//                             once, at the zoom levels you need, while online.
//
// ─── Building this into another web app ──────────────────────────────────────
// - A service worker only controls pages at or below its own folder: serve sw.js
//   from the site root (or the app's folder) and register it from the page:
//       navigator.serviceWorker.register('/sw.js')
// - A page has one service worker. If the app already has one (Workbox, the Vite
//   or Angular PWA plugin, …) do not add this file: copy the tile rule (tile()) into
//   that one and let the app's own worker cache the app files.
// - PRECACHE is only a head start: files that do not exist are skipped, and every
//   page, script, style, image and font the app loads is saved anyway the first
//   time it is loaded online. With a bundler (hashed file names) it can stay empty.
// - Data requests (fetch / XHR, e.g. an API or the weather forecast) are not
//   touched. The strategy code keeps the last forecast in localStorage itself.
// - Change the tile URL test in the fetch handler if the app uses another map.
// - Bump the version in the cache names to throw away the old caches.

const APP_CACHE = 'strategy-app-v2';
const TILE_CACHE = 'strategy-tiles-v1';
const MAX_TILES = 4000;          // about 100 MB at most; the oldest go first

const PRECACHE = [
    'viewer.html', 'style.css',
    'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css',
    'vendor/leaflet/images/layers.png', 'vendor/leaflet/images/layers-2x.png',
    'vendor/leaflet/images/marker-icon.png', 'vendor/leaflet/images/marker-icon-2x.png',
    'vendor/leaflet/images/marker-shadow.png',
    'strategy/strategy.css', 'strategy/raceContext.js', 'strategy/powerCurve.js', 'strategy/solverRegistry.js',
    'strategy/simulator.js', 'strategy/solarForecast.js', 'strategy/energyPlanner.js',
    'strategy/strategyUI.js', 'strategy/raceInput.js', 'strategy/routeCompare.js',
    'strategy/solvers/exampleSolver.js', 'strategy/solvers/socPerKmSolver.js',
    'strategy/solvers/powerModelSolver.js', 'strategy/solvers/motorSocSolver.js',
    'strategy/solvers/powerScaleSolver.js',
];
const APP_KINDS = ['document', 'script', 'style', 'image', 'font', 'manifest'];

self.addEventListener('install', event => {
    event.waitUntil(caches.open(APP_CACHE)
        .then(c => Promise.all(PRECACHE.map(f => c.add(f).catch(() => {}))))   // a missing file is no reason to fail
        .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
    event.waitUntil(caches.keys()
        .then(keys => Promise.all(keys.filter(k => k.startsWith('strategy-') && k !== APP_CACHE && k !== TILE_CACHE)
                                      .map(k => caches.delete(k))))
        .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.hostname.endsWith('tile.openstreetmap.org')) event.respondWith(tile(req));
    else if (url.origin === self.location.origin && APP_KINDS.includes(req.destination)) event.respondWith(appFile(req));
});

async function appFile(req) {
    const cache = await caches.open(APP_CACHE);
    const key = new URL(req.url).pathname;                      // ?v=… cache busters share one copy
    try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (res.ok) cache.put(key, res.clone());
        return res;
    } catch (err) {
        const hit = await cache.match(key) || await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        throw err;
    }
}

async function tile(req) {
    const cache = await caches.open(TILE_CACHE);
    const hit = await cache.match(req);
    const refresh = () => fetch(req).then(res => {
        if (res.ok) cache.put(req, res.clone()).then(() => trim(cache));
        return res;
    });
    if (hit) {
        const expires = Date.parse(hit.headers.get('Expires') || '');
        if (isFinite(expires) && expires < Date.now()) refresh().catch(() => {});   // stale: renew in the background
        return hit;
    }
    return refresh();
}

let trimming = false;
async function trim(cache) {
    if (trimming) return;
    trimming = true;
    try {
        const keys = await cache.keys();
        for (let i = 0; i < keys.length - MAX_TILES; i++) await cache.delete(keys[i]);   // oldest first
    } finally { trimming = false; }
}
