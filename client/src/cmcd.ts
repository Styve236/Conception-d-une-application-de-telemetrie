// ============================================================================
// CMCD — Common Media Client Data (CTA-5004), métadonnées client → CDN/serveur.
// Sérialisation en paramètre de requête ?CMCD=… :
//  - liste de paires key=value séparées par des virgules
//  - chaînes entre guillemets doubles, nombres sans guillemets
//  - booléens transmis par la seule présence de la clé
//  - clés en ordre lexicographique
// Clés utilisées ici : br, bl, cid, d, mtp, ot, pr, sid, st, su, v
// ============================================================================
// Valeur CMCD : undefined/false = clé omise à la sérialisation (CTA-5004 §4.2).
export type CmcdValue = string | number | boolean | undefined;

/** Sérialise un dictionnaire CMCD en chaîne conforme CTA-5004. */
export function serializeCmcd(map: Record<string, CmcdValue>): string {
  const keys = Object.keys(map)
    .filter((k) => map[k] !== undefined && map[k] !== null && map[k] !== false)
    .sort(); // ordre lexicographique recommandé
  const parts = keys.map((key) => {
    const value = map[key];
    if (value === true) return key; // booléen : présence seule
    if (typeof value === 'number') {
      // Entiers sans décimales, réels arrondis au centième (spec CTA-5004 §4.2)
      return Number.isInteger(value) ? `${key}=${value}` : `${key}=${value.toFixed(2)}`;
    }
    return `${key}="${String(value).replace(/"/g, '\\"')}"`; // chaîne entre guillemets
  });
  return parts.join(',');
}

/** Ajoute (ou remplace) le paramètre CMCD sur une URL. */
export function withCmcd(url: string, map: Record<string, CmcdValue>): string {
  if (!Object.keys(map).length) return url;
  const u = new URL(url);
  u.searchParams.set('CMCD', serializeCmcd(map));
  return u.href;
}

/** Valeurs de ot (object type) : manifeste, init, vidéo, audio (CTA-5004 §4.3). */
export const CmcdObjectType = {
  manifest: 'm',
  init: 'i',
  video: 'v',
  audio: 'a',
} as const;
