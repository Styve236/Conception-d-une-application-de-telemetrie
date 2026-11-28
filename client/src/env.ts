// Paramètres d'exécution : lus depuis l'URL (permet au banc d'essai de piloter
// le lecteur : ?algo=bola&base=https://localhost:8443&auto=1&run=xyz).
export interface EnvOptions {
  /** Nom de la stratégie ABR (clé du registre). */
  algo: string;
  /** Base du serveur de contenu (choisit aussi le protocole HTTP/1.1 vs h2/h3). */
  baseUrl: string;
  /** Chemin du MPD relativement à baseUrl. */
  mpdPath: string;
  /** Titre de la vidéo (affiché par l'UI, transmis par le catalogue). */
  title: string;
  /** Lecture automatique (bench) : démarre sans interaction. */
  auto: boolean;
  /** Identifiant de run (banc d'essai). */
  runId: string;
  /** Nom du scénario réseau (banc d'essai, informationnel côté client). */
  scenario: string;
  /** Objectif de buffer, s. */
  targetBuffer: number;
  /** Couper le son (autoplay). */
  muted: boolean;
  /** Désactiver le cache HTTP (expériences). */
  nocache: boolean;
  /** Activer CMCD (CTA-5004) sur les requêtes de segments. */
  cmcd: boolean;
}

const DEFAULT_MPD = '/content/dash/stream.mpd';

export function readEnv(): EnvOptions {
  const p = new URLSearchParams(location.search);
  // Base par défaut = origine courante : en production (servie par nginx),
  // les segments passent par le même schéma que la page — http:// = HTTP/1.1,
  // https:// = HTTP/2 puis HTTP/3 (Alt-Svc). En dev local, ?base= permet de
  // viser explicitement :8080 ou :8443.
  let baseUrl = p.get('base') ?? location.origin;
  // Contenu mixte interdit (spec Fetch §4.2) : si la page est servie en
  // HTTPS, la base doit l'être aussi.
  if (location.protocol === 'https:' && baseUrl.startsWith('http:')) {
    baseUrl = baseUrl.replace('http://', 'https://').replace(':8080', ':8443');
  }
  return {
    algo: p.get('algo') ?? 'throughput',
    baseUrl,
    mpdPath: p.get('video') ?? DEFAULT_MPD,
    title: p.get('title') ?? '',
    auto: p.get('auto') === '1',
    runId: p.get('run') ?? '',
    scenario: p.get('scenario') ?? '',
    targetBuffer: Number(p.get('buffer') ?? 30),
    muted: p.get('muted') === '1' || p.get('auto') === '1',
    nocache: p.get('nocache') === '1',
    cmcd: p.get('cmcd') !== '0',
  };
}

/** URL absolue d'une ressource à partir de la base sélectionnée. */
export function resolveUrl(base: string, path: string): string {
  return new URL(path, base.endsWith('/') ? base : base + '/').href;
}
