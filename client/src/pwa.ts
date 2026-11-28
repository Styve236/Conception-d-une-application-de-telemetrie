// Enregistrement du Service Worker (PWA) + affichage de l'état réseau.
// En production (build servi par nginx sous /app/), le SW met la coquille
// applicative en cache pour le mode hors-ligne de l'UI (voir public/sw.js).
export function registerServiceWorker(statusEl: HTMLElement | null): void {
  const setPwa = (text: string) => { if (statusEl) statusEl.textContent = text; };

  if (!('serviceWorker' in navigator)) {
    setPwa('PWA : Service Worker non supporté');
    return;
  }
  if (!import.meta.env.PROD) {
    setPwa('PWA : SW actif seulement sur le build de production (/app/)');
    return;
  }
  navigator.serviceWorker
    .register('/app/sw.js', { scope: '/app/' })
    .then((reg) => { setPwa(`PWA : SW enregistré (${reg.scope.includes('/app/') ? 'production' : '?'})`); })
    .catch((e) => { setPwa(`PWA : échec d'enregistrement — ${e.message}`); });

  const netEl = document.getElementById('pill-net');
  const updateNet = () => { if (netEl) netEl.textContent = navigator.onLine ? 'en ligne' : 'hors ligne'; };
  window.addEventListener('online', updateNet);
  window.addEventListener('offline', updateNet);
  updateNet();
}
