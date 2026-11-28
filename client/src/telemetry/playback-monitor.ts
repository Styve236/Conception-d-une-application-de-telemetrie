// ============================================================================
// Surveillance de la lecture (HTMLMediaElement) :
//  - temps de démarrage : requête→première image affichée, mesuré avec
//    requestVideoFrameCallback (précis) sinon événement playing (approx.)
//  - rebufferings : stalled/waiting → reprise de la progression de currentTime
//  - échantillonnage 1 s : niveau de buffer, frames perdues/décodées
//    (HTMLMediaElement.getVideoPlaybackQuality(), spec HTML)
//  - Network Information API (quand disponible) : effectiveType/downlink/rtt
// ============================================================================
import type { QoeTracker } from './qoe.js';
import type { TelemetryClient } from './beacon.js';

/** HTMLVideoElement étendu avec requestVideoFrameCallback (pas encore dans tous les lib DOM). */
type RvfcVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, metadata: { mediaTime: number }) => void) => number;
};

/** Informations réseau du Network Information API (spec informelle, partielle). */
type NetworkInfo = {
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
  addEventListener?: (type: string, cb: () => void) => void;
};

export interface PlaybackStats {
  startupMs: number | null;
  rebufferCount: number;
  rebufferTotalMs: number;
  droppedFrames: number;
  totalFrames: number;
}

export class PlaybackMonitor {
  private tStart = 0;
  private startupMs: number | null = null;
  private firstFrameSeen = false;
  private rebufferStart: number | null = null;
  private rebufferCount = 0;
  private rebufferTotalMs = 0;
  private lastCurrentTime = 0;
  private sampler: ReturnType<typeof setInterval> | null = null;
  /** Rebufferings observés, pour les graphiques de l'UI. */
  private readonly rebufferList: { t: number; durationMs: number }[] = [];
  private stats: PlaybackStats = {
    startupMs: null, rebufferCount: 0, rebufferTotalMs: 0, droppedFrames: 0, totalFrames: 0,
  };

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly telemetry: TelemetryClient,
    private readonly qoe: QoeTracker,
    /** Fourni par le moteur : niveau de buffer courant (s). */
    private readonly getBufferLevel: () => number,
  ) {}

  /** Démarre la surveillance (à appeler juste avant video.play()). */
  start(): void {
    this.tStart = performance.now();
    const v = this.video;

    // --- Première image affichée ---
    const rvfc = (v as RvfcVideo).requestVideoFrameCallback;
    if (typeof rvfc === 'function') {
      rvfc.call(v as RvfcVideo, (_now, metadata) => {
        if (metadata.mediaTime > 0 || this.firstFrameSeen) this.onFirstFrame('requestVideoFrameCallback');
      });
    }
    v.addEventListener('playing', () => this.onFirstFrame('playing'), { once: true });

    // --- Rebuffering : waiting pendant la lecture → reprise ---
    v.addEventListener('waiting', () => {
      // Un waiting avant la première image fait partie du temps de démarrage,
      // pas du rebuffering (convention classique des études QoE).
      if (!this.firstFrameSeen || this.rebufferStart !== null) return;
      this.rebufferStart = performance.now();
      this.telemetry.record('rebuffer_start', { mediaTime: Number(v.currentTime.toFixed(3)) });
    });
    const onProgress = () => {
      if (this.rebufferStart === null) return;
      // Reprise : currentTime avance à nouveau
      if (v.currentTime > this.lastCurrentTime + 1e-4 || !v.paused) {
        const durationMs = performance.now() - this.rebufferStart;
        this.rebufferStart = null;
        if (durationMs > 120) { // ignore les micro-pauses < 120 ms
          this.rebufferCount++;
          this.rebufferTotalMs += durationMs;
          this.qoe.noteRebuffer(durationMs / 1000);
          this.stats.rebufferCount = this.rebufferCount;
          this.stats.rebufferTotalMs = Math.round(this.rebufferTotalMs);
          this.rebufferList.push({ t: (performance.now() - this.tStart) / 1000, durationMs: Math.round(durationMs) });
          this.telemetry.record('rebuffer', {
            durationMs: Math.round(durationMs),
            mediaTime: Number(v.currentTime.toFixed(3)),
          });
        }
      }
    };
    v.addEventListener('timeupdate', onProgress);
    v.addEventListener('playing', onProgress);

    v.addEventListener('timeupdate', () => { this.lastCurrentTime = v.currentTime; });

    // --- Fin de lecture ---
    v.addEventListener('ended', () => {
      this.telemetry.record('ended', { mediaTime: Number(v.currentTime.toFixed(3)) });
      void this.telemetry.endSession(this.summary());
    });

    // --- Échantillonnage périodique (buffer, frames, lecture) ---
    this.sampler = setInterval(() => this.sample(), 1000);

    // --- Network Information API (si disponible) ---
    const conn = (navigator as unknown as { connection?: NetworkInfo }).connection;
    if (conn) {
      const report = () => this.telemetry.record('network', {
        effectiveType: conn.effectiveType ?? null,
        downlinkMbps: conn.downlink ?? null,
        rttMs: conn.rtt ?? null,
      });
      report();
      conn.addEventListener?.('change', report);
    }
  }

  private onFirstFrame(method: string): void {
    if (this.firstFrameSeen) return;
    this.firstFrameSeen = true;
    this.startupMs = Math.round(performance.now() - this.tStart);
    this.stats.startupMs = this.startupMs;
    // Temps de démarrage (startup delay) : requête → première image affichée
    this.telemetry.record('startup', { delayMs: this.startupMs, method });
  }

  /** Échantillon 1 s : buffer, frames perdues (getVideoPlaybackQuality), QoE. */
  private sample(): void {
    const v = this.video;
    const quality = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality() : null;
    this.stats.droppedFrames = quality?.droppedVideoFrames ?? 0;
    this.stats.totalFrames = quality?.totalVideoFrames ?? 0;
    this.telemetry.record('buffer', {
      level: Number(this.getBufferLevel().toFixed(2)),
      currentTime: Number(v.currentTime.toFixed(3)),
      dropped: this.stats.droppedFrames,
      decoded: this.stats.totalFrames,
      readyState: v.readyState,
      paused: v.paused,
    });
    this.telemetry.record('qoe', { ...this.qoe.snapshot });
  }

  get playbackStats(): PlaybackStats {
    return { ...this.stats };
  }

  /** Liste des rebufferings (temps relatif au démarrage, ms). */
  get rebufferEvents(): { t: number; durationMs: number }[] {
    return [...this.rebufferList];
  }

  /** Résumé final pour la clôture de session. */
  summary(): Record<string, unknown> {
    this.sample();
    return {
      playback: this.stats,
      qoe: this.qoe.snapshot,
    };
  }

  stop(): void {
    if (this.sampler) clearInterval(this.sampler);
    this.sampler = null;
  }
}
