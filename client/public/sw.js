// Service Worker (W3C Service Workers / PWA) — mode hors-ligne pour l'UI.
// Stratégies :
//   - documents HTML (navigations) : network-first avec repli cache — garantit
//     qu'un redéploiement est visible immédiatement (l'HTML en cache ne doit
//     jamais référencer des assets Vite hachés supprimés du serveur) ;
//   - assets hachés / manifest / icône : stale-while-revalidate (immuables) ;
//   - télémétrie (/api) et contenu média (/content) : réseau systématique
//     (segments déjà couverts par le cache HTTP navigateur via Cache-Control).
const CACHE = 'abr-shell-v3';
const SHELL = ['./', './index.html', './player.html', './admin.html', './dashboard.html', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;               // POST télémétrie : jamais intercepté
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return;    // API : toujours réseau
  if (url.pathname.startsWith('/content/')) return; // segments : cache HTTP navigateur
  if (url.origin !== self.location.origin) return;

  // Documents HTML : réseau d'abord (fraîcheur), cache en repli hors-ligne.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('./')))
    );
    return;
  }

  // Autres ressources de l'app : cache-first avec mise à jour en arrière-plan.
  event.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
