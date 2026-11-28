// ============================================================================
// Client de télémétrie — envoi au collecteur :
//  - POST initial pour créer la session
//  - batching des événements (tampon + flush périodique)
//  - navigator.sendBeacon (survit à la fermeture de l'onglet) avec fallback
//    fetch keepalive. Corps en text/plain contenant du JSON : une requête
//    "simple" au sens CORS (pas de préflight OPTIONS) — cf. JOURNAL.md.
//  - mode dégradé hors-ligne : les événements sont conservés en mémoire
//    si le collecteur est injoignable (le lecteur continue de fonctionner).
// ============================================================================
import type { SessionMeta } from './types.js';
import type { TelemetryEvent } from '../types.js';

export class TelemetryClient {
  private queue: TelemetryEvent[] = [];
  private sessionId: string | null = null;
  private offline = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ended = false;
  /** performance.now() à la création — base de temps relative des événements. */
  readonly t0 = performance.now();

  private constructor(private readonly apiBase: string) {}

  static async create(meta: SessionMeta): Promise<TelemetryClient> {
    const client = new TelemetryClient('/api/v1');
    try {
      const res = await fetch(`${client.apiBase}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          ...meta,
          userAgent: navigator.userAgent,
          href: location.href,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { id: string };
      client.sessionId = body.id;
    } catch (e) {
      client.offline = true;
      console.warn('[télémétrie] collecteur injoignable, mode local :', e);
    }
    client.startFlushLoop();
    // Flush de sécurité à la fermeture/rafraîchissement de la page
    window.addEventListener('pagehide', () => { void client.flush(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void client.flush();
    });
    return client;
  }

  private startFlushLoop(): void {
    this.timer = setInterval(() => { void this.flush(); }, 3000);
  }

  get id(): string | null {
    return this.sessionId;
  }

  /** Enregistre un événement (envoyé au prochain flush). */
  record(type: string, payload: Record<string, unknown>): void {
    this.queue.push({
      type,
      ts: Date.now(),
      payload: { t: Math.round(performance.now() - this.t0), ...payload },
    });
  }

  /** Envoie le lot d'événements au collecteur. */
  async flush(): Promise<boolean> {
    if (!this.queue.length || !this.sessionId) return true;
    const events = this.queue;
    this.queue = [];
    const url = `${this.apiBase}/sessions/${this.sessionId}/events`;
    const body = JSON.stringify({ events });

    // navigator.sendBeacon : requête asynchrone "fire and forget" qui survit
    // à la navigation (spec Beacon). Blob text/plain → simple request CORS.
    if (typeof navigator.sendBeacon === 'function') {
      try {
        const blob = new Blob([body], { type: 'text/plain' });
        if (navigator.sendBeacon(url, blob)) return true;
      } catch { /* repli sur fetch */ }
    }

    // Fallback : fetch keepalive (spéc Fetch §2.2.6) — la requête survit aussi.
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body,
        keepalive: true,
      });
      return res.ok;
    } catch {
      // Échec réseau : on remet les événements en file (perte tolérée si page fermée)
      this.queue = events.concat(this.queue);
      return false;
    }
  }

  /** Clôture la session avec le résumé final (calcul serveur + client). */
  async endSession(summary: Record<string, unknown>): Promise<void> {
    if (!this.sessionId || this.ended) {
      await this.flush();
      return;
    }
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    await this.flush();
    try {
      await fetch(`${this.apiBase}/sessions/${this.sessionId}/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(summary),
        keepalive: true,
      });
    } catch { /* mode local */ }
  }
}
