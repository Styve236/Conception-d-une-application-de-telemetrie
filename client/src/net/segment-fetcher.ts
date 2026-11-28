// ============================================================================
// Téléchargement de segments — Fetch API + ReadableStream (spec Fetch).
// Le débit est mesuré OCTET PAR OCTET pendant le téléchargement (reader.read()),
// ce qui donne un échantillon de débit par segment et permet une mesure
// progressive (onProgress) pour les algorithmes réactifs.
// Corrélé avec Resource Timing (DNS/TCP/TLS/TTFB précis, cf. getResourceTiming)
// grâce à l'en-tête Timing-Allow-Origin posé par nginx.
// ============================================================================
import type { Representation, SegmentDownloadMetrics, SegmentTiming, TrackKind } from '../types.js';
import { withCmcd, type CmcdValue } from '../cmcd.js';

export class SegmentFetchError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`Échec de téléchargement ${url} : HTTP ${status}`);
  }
}

export interface FetchSegmentOptions {
  /** Métadonnées CMCD (CTA-5004) ajoutées à la requête. */
  cmcd?: Record<string, CmcdValue>;
  signal?: AbortSignal;
  /** Appelé à chaque chunk reçu (mesure progressive). */
  onProgress?: (bytes: number, elapsedMs: number) => void;
  /** Désactiver le cache HTTP (Cache-Control ignoré côté client). */
  noCache?: boolean;
}

export interface FetchedSegment {
  metrics: SegmentDownloadMetrics;
  data: ArrayBuffer;
}

/** Entrée Resource Timing d'une URL (null si non disponible cross-origin). */
export function getResourceTiming(url: string): PerformanceResourceTiming | null {
  const entries = performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[];
  return entries.length ? entries[entries.length - 1] : null;
}

/** Décomposition réseau d'une requête (Resource Timing, spec Performance Timeline). */
export function networkPhases(url: string): { dnsMs: number; tcpMs: number; tlsMs: number; ttfbMs: number; totalMs: number } | null {
  const e = getResourceTiming(url);
  if (!e || e.requestStart === 0) return null;
  return {
    dnsMs: e.domainLookupEnd - e.domainLookupStart,
    tcpMs: e.connectEnd - e.connectStart,
    tlsMs: e.secureConnectionStart > 0 ? e.connectEnd - e.secureConnectionStart : 0,
    ttfbMs: e.responseStart - e.requestStart,
    totalMs: e.responseEnd - e.startTime,
  };
}

export class SegmentFetcher {
  /** @param noCache global : force cache:'no-store' (expériences sans cache HTTP). */
  constructor(private readonly globalNoCache = false) {}

  /** URL d'un segment avec CMCD éventuel. */
  urlFor(rep: Representation, number: number, cmcd?: Record<string, CmcdValue>): string {
    const url = rep.segmentUrl(number);
    return cmcd ? withCmcd(url, cmcd) : url;
  }

  /**
   * Télécharge un segment en mesurant : TTFB, durée totale, débit.
   * Le lecteur ReadableStream permet la mesure du débit pendant le transfert.
   */
  async fetchSegment(
    rep: Representation,
    segment: SegmentTiming,
    opts: FetchSegmentOptions = {},
  ): Promise<FetchedSegment> {
    const url = this.urlFor(rep, segment.number, opts.cmcd);
    const t0 = performance.now();

    const res = await fetch(url, {
      signal: opts.signal,
      cache: opts.noCache || this.globalNoCache ? 'no-store' : 'default',
    });
    if (!res.ok) throw new SegmentFetchError(url, res.status);
    const ttfbMs = performance.now() - t0; // ≈ DNS + TCP + TLS + traitement serveur

    // Lecture en flux : mesure du débit instantané et de la taille totale
    let bytes = 0;
    let tFirstChunk = 0;
    let tLastChunk = 0;
    const chunks: Uint8Array[] = [];

    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const now = performance.now();
        if (bytes === 0) tFirstChunk = now;
        tLastChunk = now;
        bytes += value.byteLength;
        chunks.push(value);
        opts.onProgress?.(bytes, now - t0);
      }
    } else {
      // Cas de secours (pas de streaming dans la réponse)
      const buf = await res.arrayBuffer();
      bytes = buf.byteLength;
      tFirstChunk = tLastChunk = performance.now();
      chunks.push(new Uint8Array(buf));
    }

    const totalMs = performance.now() - t0;
    const contentMs = tLastChunk > tFirstChunk ? tLastChunk - tFirstChunk : 1;

    // Concatène les chunks en un seul ArrayBuffer (appendBuffer attend du binaire)
    const data = new Uint8Array(bytes);
    let offset = 0;
    for (const c of chunks) { data.set(c, offset); offset += c.byteLength; }

    const kbits = (bytes * 8) / 1000;
    const metrics: SegmentDownloadMetrics = {
      track: rep.kind,
      number: segment.number,
      representationId: rep.id,
      bitrateKbps: Math.round(rep.bandwidth / 1000),
      bytes,
      ttfbMs: Math.round(ttfbMs),
      downloadMs: Math.round(totalMs),
      contentMs: Math.round(contentMs),
      // Débit sur la durée totale (TTFB inclus) : c'est ce que l'ABR consommera
      // réellement pour télécharger le prochain segment.
      throughputKbps: Math.round(kbits / (totalMs / 1000)),
      // Débit "contenu seul" : utile pour comparer au débit nominal du CDN.
      contentThroughputKbps: Math.round(kbits / (contentMs / 1000)),
      url,
      status: res.status,
      timestamp: t0,
      segmentDurationSec: segment.duration,
    };
    return { metrics, data: data.buffer };
  }

  /** Télécharge le segment d'initialisation fMP4 (moov/trak) d'un rendu. */
  async fetchInit(rep: Representation, opts: FetchSegmentOptions = {}): Promise<ArrayBuffer> {
    const url = opts.cmcd ? withCmcd(rep.initUrl, opts.cmcd) : rep.initUrl;
    const res = await fetch(url, {
      signal: opts.signal,
      cache: opts.noCache || this.globalNoCache ? 'no-store' : 'default',
    });
    if (!res.ok) throw new SegmentFetchError(url, res.status);
    return res.arrayBuffer();
  }
}
