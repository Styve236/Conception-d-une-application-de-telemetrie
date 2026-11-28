// Types partagés du client ABR — typage strict partout.

/** Type de piste (AdaptationSet DASH). */
export type TrackKind = 'video' | 'audio';

/** Un segment tel que décrit par le MPD (SegmentTemplate + SegmentTimeline). */
export interface SegmentTiming {
  /** Numéro du segment (valeur $Number$ du template). */
  number: number;
  /** Début du segment sur la timeline du média, en secondes. */
  start: number;
  /** Durée du segment, en secondes. */
  duration: number;
}

/** Une représentation (rendu) d'un AdaptationSet — ISO/IEC 23009-1 §5. */
export interface Representation {
  /** Identifiant ($RepresentationID$). */
  id: string;
  kind: TrackKind;
  /** Bande passante annoncée, bits/s (attribut @bandwidth). */
  bandwidth: number;
  /** Chaîne de codecs ISO BMFF, ex. "avc1.640028" ou "mp4a.40.2". */
  codecs: string;
  width: number;
  height: number;
  /** MIME complet pour MediaSource.isTypeSupported(), ex. video/mp4; codecs="…". */
  mimeType: string;
  /** URL du segment d'initialisation (init fMP4). */
  initUrl: string;
  /** Construit l'URL du segment portant ce numéro. */
  segmentUrl: (number: number) => string;
  /** Segments issus du SegmentTimeline (ou calculés depuis @duration). */
  segments: SegmentTiming[];
  /** Durée cible d'un segment, en secondes. */
  segmentDuration: number;
}

/** Résultat du parsing d'un MPD. */
export interface MpdInfo {
  url: string;
  title: string;
  /** Durée totale du média (Period), en secondes. */
  duration: number;
  representations: Representation[];
}

/** Métriques d'un téléchargement de segment (Fetch API + ReadableStream). */
export interface SegmentDownloadMetrics {
  track: TrackKind;
  number: number;
  representationId: string;
  /** Débit encodé du rendu choisi, kbps. */
  bitrateKbps: number;
  bytes: number;
  /** Temps jusqu'au premier octet reçu (≈ DNS+TCP+TLS+serveur), ms. */
  ttfbMs: number;
  /** Durée totale de la requête, ms (TTFB inclus). */
  downloadMs: number;
  /** Durée du transfert du corps seul (hors TTFB), ms. */
  contentMs: number;
  /** Débit mesuré = octets·8 / durée totale → utilisé par l'ABR, kbps. */
  throughputKbps: number;
  /** Débit mesuré sur le corps seul (hors TTFB), kbps. */
  contentThroughputKbps: number;
  url: string;
  status: number;
  timestamp: number;
  segmentDurationSec: number;
}

/** Contexte passé aux stratégies ABR pour choisir le prochain rendu. */
export interface AbrContext {
  /** Niveau de buffer courant (durée disponible après la tête de lecture), s. */
  bufferLevelSeconds: number;
  /** Débit réseau estimé (moyenne harmonique par défaut), kbps. */
  throughputKbps: number;
  /** Derniers échantillons de débit bruts (par segment), kbps. */
  throughputSamplesKbps: number[];
  /** Latence moyenne récente (TTFB des segments), ms. */
  latencyMs: number;
  /** Index courant dans l'échelle (ladder). */
  currentIndex: number;
  /** Index du segment à télécharger. */
  segmentIndex: number;
  segmentDurationSec: number;
  /** Démarrage à froid : pas encore assez d'échantillons de débit. */
  isColdStart: boolean;
  /** Secondes de lecture écoulées depuis le dernier switch de qualité. */
  secondsSinceLastSwitch: number;
  /** Position de lecture courante, s. */
  elapsedSeconds: number;
  /** Objectif de buffer du lecteur, s. */
  targetBufferSeconds: number;
}

/** Décision d'une stratégie ABR. */
export interface AbrDecision {
  index: number;
  reason: string;
}

/** Point de série temporelle pour les graphiques (t en secondes). */
export interface ChartPoint {
  t: number;
  value: number;
}

/** Interface commune des algorithmes ABR — pattern Strategy (interchangeables). */
export interface AbrStrategy {
  readonly name: string;
  /** Libellé français court pour l'UI. */
  readonly label: string;
  choose(ctx: AbrContext, ladder: Representation[]): AbrDecision;
}

/** Événement de télémétrie envoyé au collecteur. */
export interface TelemetryEvent {
  type: string;
  /** Horodatage mur (epoch ms). */
  ts: number;
  /** Données de l'événement (contient aussi t = performance.now relatif). */
  payload: Record<string, unknown>;
}

