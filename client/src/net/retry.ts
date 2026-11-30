// ============================================================================
// Fetch tolérant aux pannes transitoires (plan gratuit Render, réseau mobile).
// ----------------------------------------------------------------------------
// Sur Render Free, le conteneur s'endort après ~15 min. Au premier accès,
// l'edge peut répondre 502/503 pendant le réveil (~30-60 s). Une requête
// unique laisse l'utilisateur face à une erreur alors que le service est déjà
// rétabli. Ce helper retente jusqu'à 3 fois avec un délai croissant.
//
// Les erreurs définitives (401, 403, 404, 400…) ne sont pas retentées :
// l'appelant conserve la Réponse et gère lui-même le statut (ex. redirect
// vers le login sur 401). Seuls 408, 429 et 5xx, ainsi que les erreurs
// réseau/timeout, déclenchent une nouvelle tentative.
// ============================================================================

/** Délai maximum d'une tentative (ms) — assez court pour ne pas bloquer l'UI. */
const TIMEOUT_MS = 15_000;

/**
 * @param url URL relative ou absolue à récupérer.
 * @param init options fetch (méthode, corps, en-têtes, credentials…).
 * @param attempts nombre maximum de tentatives (défaut 3).
 */
export async function fetchWithRetry(
  url: string,
  init?: RequestInit,
  attempts = 3,
): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    // Anomalie réseau = transitoire par défaut ; on ne changera ce drapeau
    // que si le serveur répond avec un statut non retryable.
    let retryable = true;
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status}`);
      retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      // On renvoie la dernière Réponse non ok à l'appelant plutôt que de
      // jeter l'information : il doit pouvoir distinguer 401/404/409.
      if (!retryable || i === attempts - 1) return res;
    } catch (e) {
      last = e;
      if (i === attempts - 1) break;
    }
    // 400 ms puis 800 ms : le service a le temps de se réveiller.
    await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)));
  }
  throw last instanceof Error ? last : new Error(String(last));
}
