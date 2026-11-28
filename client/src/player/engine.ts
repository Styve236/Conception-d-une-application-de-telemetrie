// ============================================================================
// Moteur de streaming — orchestre tout le lecteur :
//   MPD (ISO/IEC 23009-1) → sélection ABR → téléchargement mesuré (Fetch +
//   ReadableStream + CMCD CTA-5004) → insertion MSE (SourceBuffer) → lecture.
//   Télémétrie : un événement par segment, switch, rebuffer, buffer 1/s, QoE.
// ============================================================================
import type { AbrContext, MpdInfo, Representation, SegmentDownloadMetrics, ChartPoint } from '../types.js';
export type { ChartPoint } from '../types.js';
import { parseMpd } from '../mpd/parser.js';
import { SegmentFetcher, networkPhases } from '../net/segment-fetcher.js';
import { ThroughputEstimator } from '../net/throughput.js';
import { MseController } from './mse-controller.js';
import { AbrManager } from '../abr/manager.js';
import { QoeTracker, type QoeSnapshot } from '../telemetry/qoe.js';
import { TelemetryClient } from '../telemetry/beacon.js';
import { PlaybackMonitor } from '../telemetry/playback-monitor.js';
import { CmcdObjectType, withCmcd } from '../cmcd.js';

export interface EngineStats {
  throughputKbps: number;
  currentBitrateKbps: number;
  currentResolution: string;
  bufferLevelSeconds: number;
  startupMs: number | null;
  rebufferCount: number;
  rebufferTotalMs: number;
  switchCount: number;
  droppedFrames: number;
  totalFrames: number;
  segmentsDownloaded: number;
  playbackSeconds: number;
  ladderKbps: number[];
  rebufferEvents: { t: number; durationMs: number }[];
  playedPoints: ChartPoint[];
  throughputPoints: ChartPoint[];
  bufferPoints: ChartPoint[];
  qoe: QoeSnapshot;
}

export interface StreamingEngineOptions {
  video: HTMLVideoElement;
  /** URL absolue du MPD. */
  mpdUrl: string;
  strategyName: string;
  /** Objectif de buffer, s. */
  targetBufferSeconds: number;
  telemetry: TelemetryClient;
  /** Gestionnaire ABR (stratégie + hystérésis). */
  abr: AbrManager;
  /** Envoyer les métadonnées CMCD (CTA-5004). */
  cmcd: boolean;
  /** Messages de log pour l'UI. */
  log?: (message: string, level?: 'info' | 'warn' | 'err') => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Sérialise les métriques d'un segment pour la télémétrie (champs plats). */
function toRecord(m: SegmentDownloadMetrics): Record<string, unknown> {
  return {
    track: m.track,
    number: m.number,
    rep: m.representationId,
    bitrateKbps: m.bitrateKbps,
    bytes: m.bytes,
    ttfbMs: m.ttfbMs,
    downloadMs: m.downloadMs,
    contentMs: m.contentMs,
    throughputKbps: m.throughputKbps,
    contentThroughputKbps: m.contentThroughputKbps,
    status: m.status,
    segmentDuration: m.segmentDurationSec,
  };
}

export class StreamingEngine {
  private readonly fetcher: SegmentFetcher;
  private readonly estimator = new ThroughputEstimator();
  private mse!: MseController;
  private mpd!: MpdInfo;
  private videoLadder: Representation[] = [];
  private audioRep: Representation | null = null;
  private monitor!: PlaybackMonitor;
  private qoe!: QoeTracker;

  private nextIndex = 0;        // index dans la timeline vidéo
  private audioCursor = 0;      // index dans la timeline audio
  private lastInitVideoId: string | null = null;
  private lastInitAudioId: string | null = null;
  private segmentsDownloaded = 0;
  private switchCount = 0;

  private stopped = false;
  private pumpActive = false;
  /** Génération courante (incrémentée sur seek : invalide la boucle en cours). */
  private generation = 0;
  private rebuilding = false;
  private bufferSampler: ReturnType<typeof setInterval> | null = null;

  // Séries pour les graphiques de l'UI
  private readonly playedPoints: ChartPoint[] = [];
  private readonly throughputPoints: ChartPoint[] = [];
  private readonly bufferPoints: ChartPoint[] = [];

  constructor(private readonly opts: StreamingEngineOptions) {
    this.fetcher = new SegmentFetcher();
  }

  private log(message: string, level: 'info' | 'warn' | 'err' = 'info'): void {
    this.opts.log?.(message, level);
  }

  // --------------------------------------------------------------------------
  // Démarrage
  // --------------------------------------------------------------------------
  async start(): Promise<void> {
    const video = this.opts.video;
    this.stopped = false;

    // --- 1. Téléchargement + parsing du MPD (ISO/IEC 23009-1) ---
    // CMCD sur la requête du manifeste : ot=m (object type manifeste)
    const mpdUrl = this.opts.cmcd
      ? withCmcd(this.opts.mpdUrl, {
        ot: CmcdObjectType.manifest, su: true, sid: this.shortSessionId(),
        cid: 'dash-test', st: 'v', v: true,
      })
      : this.opts.mpdUrl;

    const t0 = performance.now();
    const mpdRes = await fetch(mpdUrl);
    if (!mpdRes.ok) throw new Error(`MPD inaccessible : HTTP ${mpdRes.status}`);
    const xml = await mpdRes.text();
    const mpdTotalMs = performance.now() - t0;
    this.mpd = parseMpd(xml, this.opts.mpdUrl);

    // Impact du DNS/TCP/TLS sur le démarrage : Resource Timing du MPD
    // (nécessite l'en-tête Timing-Allow-Origin côté serveur, cf. nginx).
    const phases = networkPhases(this.opts.mpdUrl);
    this.opts.telemetry.record('mpd_timing', {
      totalMs: Math.round(mpdTotalMs),
      representations: this.mpd.representations.length,
      ...(phases ?? {}),
    });
    this.log(`MPD : ${this.mpd.representations.length} représentations, durée ${this.mpd.duration.toFixed(0)}s`
      + (phases ? ` — DNS ${phases.dnsMs.toFixed(0)}ms, TCP ${phases.tcpMs.toFixed(0)}ms, TLS ${phases.tlsMs.toFixed(0)}ms, TTFB ${phases.ttfbMs.toFixed(0)}ms` : ''));

    // --- 2. Échelle (ladder) et piste audio ---
    this.videoLadder = this.mpd.representations
      .filter((r) => r.kind === 'video')
      .sort((a, b) => a.bandwidth - b.bandwidth);
    this.audioRep = this.mpd.representations.find((r) => r.kind === 'audio') ?? null;
    if (!this.videoLadder.length) throw new Error('Pas de représentation vidéo dans le MPD');
    this.log(`Échelle : ${this.videoLadder.map((r) => `${Math.round(r.bandwidth / 1000)}k/${r.height}p`).join('  ')}`);

    // --- 3. QoE + MSE (W3C Media Source Extensions) ---
    const segDur = this.videoLadder[0].segmentDuration || 2;
    this.qoe = new QoeTracker(this.videoLadder.map((r) => r.bandwidth / 1000), segDur);
    this.mse = new MseController(video);
    await this.mse.attach(this.videoLadder[0].mimeType, this.audioRep?.mimeType ?? '');
    this.mse.setDuration(this.mpd.duration);

    // --- 4. Surveillance de la lecture ---
    this.monitor = new PlaybackMonitor(video, this.opts.telemetry, this.qoe, () => this.bufferLevel());
    this.monitor.start();
    this.opts.telemetry.record('session_meta', {
      algo: this.opts.strategyName,
      mpd: this.opts.mpdUrl,
      duration: this.mpd.duration,
      ladder: this.videoLadder.map((r) => ({ id: r.id, kbps: Math.round(r.bandwidth / 1000), height: r.height })),
      cmcd: this.opts.cmcd,
      coldStartRep: this.videoLadder[0].id,
    });

    // Échantillonnage du buffer pour les graphiques de l'UI
    this.bufferSampler = setInterval(() => {
      if (!this.stopped) {
        this.bufferPoints.push({
          t: (performance.now() - this.opts.telemetry.t0) / 1000,
          value: Number(this.bufferLevel().toFixed(2)),
        });
      }
    }, 1000);

    // Seek → rebuild de la MediaSource (approche simple et robuste)
    video.addEventListener('seeking', () => { void this.handleSeek(); });

    // --- 5. Boucle de téléchargement ---
    void this.pump();
  }

  // --------------------------------------------------------------------------
  // Boucle de téléchargement (scheduling des segments)
  // --------------------------------------------------------------------------
  private async pump(): Promise<void> {
    if (this.pumpActive) return;
    this.pumpActive = true;
    const gen = this.generation;

    while (!this.stopped && gen === this.generation) {
      const segments = this.videoLadder[0].segments;
      if (this.nextIndex >= segments.length) break; // tout le média est téléchargé

      const level = this.bufferLevel();
      if (level >= this.opts.targetBufferSeconds) {
        await sleep(250); // buffer plein : la lecture doit consommer
        continue;
      }

      try {
        await this.downloadAndAppendNext(gen);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.log(`Erreur segment : ${msg}`, 'err');
        this.opts.telemetry.record('error', { message: msg });
        await sleep(1000); // re-tenter au rythme de 1/s en cas d'erreur réseau
      }
    }

    this.pumpActive = false;
    if (!this.stopped && gen === this.generation && this.nextIndex >= this.videoLadder[0].segments.length) {
      this.log('Téléchargement complet du média (fin de flux)');
    }
  }

  /** Télécharge + insère le prochain segment vidéo (et l'audio correspondant). */
  private async downloadAndAppendNext(gen: number): Promise<void> {
    const segments = this.videoLadder[0].segments;
    const videoSeg = segments[this.nextIndex];

    // --- Décision ABR pour CE segment (index courant AVANT la décision) ---
    const prevIndex = this.opts.abr.current;
    const ctx = this.buildAbrContext(videoSeg);
    const decision = this.opts.abr.choose(ctx, this.videoLadder);
    const rep = this.videoLadder[Math.min(decision.index, this.videoLadder.length - 1)];
    const prevRep = this.videoLadder[prevIndex];

    if (decision.switched) {
      this.switchCount++;
      this.log(`Switch ${Math.round(prevRep.bandwidth / 1000)}k→${Math.round(rep.bandwidth / 1000)}k (${rep.height}p) : ${decision.reason}`);
      this.opts.telemetry.record('switch', {
        from: prevRep.id, to: rep.id,
        fromKbps: Math.round(prevRep.bandwidth / 1000),
        toKbps: Math.round(rep.bandwidth / 1000),
        height: rep.height,
        reason: decision.reason,
      });
    }

    // --- Téléchargement du segment vidéo (mesuré via ReadableStream) ---
    const startedAt = (performance.now() - this.opts.telemetry.t0) / 1000;
    const fetched = await this.fetcher.fetchSegment(rep, videoSeg, {
      cmcd: this.opts.cmcd ? this.cmcdFor(rep, videoSeg) : undefined,
    });

    // Seek pendant le téléchargement → abandonner (une nouvelle boucle tourne)
    if (gen !== this.generation) return;

    const m = fetched.metrics;
    this.estimator.push(m.throughputKbps);
    this.estimator.pushLatency(m.ttfbMs);
    this.segmentsDownloaded++;
    this.opts.telemetry.record('segment', { ...toRecord(m) });
    this.throughputPoints.push({ t: startedAt, value: m.throughputKbps });
    this.playedPoints.push({ t: startedAt, value: Math.round(rep.bandwidth / 1000) });
    this.qoe.noteSegment(rep.bandwidth / 1000);

    // --- Insertion MSE : init (si changement de rendu — CMAF chunk switching) ---
    if (this.lastInitVideoId !== rep.id) {
      const initData = await this.fetcher.fetchInit(rep, {
        cmcd: this.opts.cmcd
          ? { ot: CmcdObjectType.init, su: this.segmentsDownloaded < 3, sid: this.shortSessionId(), v: true }
          : undefined,
      });
      if (gen !== this.generation) return;
      await this.mse.append('video', initData);
      this.lastInitVideoId = rep.id;
    }
    await this.mse.append('video', fetched.data);

    // --- Segments audio couvrant la même fenêtre temporelle ---
    if (this.audioRep) {
      const audio = this.audioRep;
      const audioSegments = audio.segments;
      while (
        this.audioCursor < audioSegments.length &&
        audioSegments[this.audioCursor].start < videoSeg.start + videoSeg.duration - 1e-3
      ) {
        const audioSeg = audioSegments[this.audioCursor];
        const audioFetched = await this.fetcher.fetchSegment(audio, audioSeg, {
          cmcd: this.opts.cmcd ? this.cmcdFor(audio, audioSeg) : undefined,
        });
        if (gen !== this.generation) return;
        this.estimator.pushLatency(audioFetched.metrics.ttfbMs);
        this.opts.telemetry.record('segment', { ...toRecord(audioFetched.metrics) });
        if (this.lastInitAudioId !== audio.id) {
          await this.mse.append('audio', await this.fetcher.fetchInit(audio));
          this.lastInitAudioId = audio.id;
        }
        await this.mse.append('audio', audioFetched.data);
        this.audioCursor++;
      }
    }

    this.nextIndex++;
  }

  /** Construit le contexte ABR courant. */
  private buildAbrContext(videoSeg: { duration: number }): AbrContext {
    return {
      bufferLevelSeconds: this.bufferLevel(),
      throughputKbps: this.estimator.estimate(),
      throughputSamplesKbps: this.estimator.raw,
      latencyMs: this.estimator.latencyMs,
      currentIndex: this.opts.abr.current,
      segmentIndex: this.nextIndex,
      segmentDurationSec: videoSeg.duration,
      isColdStart: this.estimator.count < 2,
      secondsSinceLastSwitch: 0, // géré par le manager (hystérésis interne)
      elapsedSeconds: this.opts.video.currentTime,
      targetBufferSeconds: this.opts.targetBufferSeconds,
    };
  }

  /** Métadonnées CMCD (CTA-5004) pour une requête de segment. */
  private cmcdFor(rep: Representation, seg: { duration: number }): Record<string, string | number | boolean | undefined> {
    const mtp = this.estimator.last;
    return {
      ot: rep.kind === 'video' ? CmcdObjectType.video : CmcdObjectType.audio,
      br: Math.round(rep.bandwidth / 1000),              // débit encodé du rendu (kbps)
      d: Math.round(seg.duration * 1000),                // durée du segment (ms)
      bl: Math.round(this.bufferLevel() * 1000),         // niveau de buffer (ms)
      mtp: mtp !== undefined ? Math.round(mtp) : undefined, // débit mesuré récent (kbps)
      pr: this.opts.video.playbackRate,                  // vitesse de lecture
      sid: this.shortSessionId(),
      cid: 'dash-test',
      st: 'v',                                           // stream type : VOD
      su: this.segmentsDownloaded < 3,                   // phase de démarrage
      v: true,                                           // version CMCD 1
    };
  }

  private shortSessionId(): string {
    return this.opts.telemetry.id?.replace(/-/g, '').slice(0, 12) ?? 'nosession';
  }

  // --------------------------------------------------------------------------
  // Seek : rebuild de la MediaSource
  // --------------------------------------------------------------------------
  private async handleSeek(): Promise<void> {
    if (this.stopped || this.rebuilding) return;
    const target = this.opts.video.currentTime;
    // Cible déjà bufferée : la lecture reprend depuis le buffer, rien à faire
    if (this.mse.bufferedAhead('video', target) > 0.3 && this.mse.bufferedAhead('audio', target) > 0.3) return;

    this.rebuilding = true;
    this.generation++; // invalide la boucle de téléchargement en cours
    this.log(`Seek à ${target.toFixed(1)}s → reconstruction MSE`, 'warn');
    this.opts.telemetry.record('seek', { target });

    // Laisse la boucle courante s'arrêter, puis reconstruit la MediaSource
    await sleep(300);
    this.mse.destroy();
    await this.mse.attach(this.videoLadder[0].mimeType, this.audioRep?.mimeType ?? '');
    this.mse.setDuration(this.mpd.duration);
    this.lastInitVideoId = null;
    this.lastInitAudioId = null;

    // Reprend au segment contenant la cible
    const segments = this.videoLadder[0].segments;
    const idx = segments.findIndex((s) => target >= s.start && target < s.start + s.duration);
    this.nextIndex = idx >= 0 ? idx : 0;
    if (this.audioRep) {
      const aidx = this.audioRep.segments.findIndex((s) => target >= s.start && target < s.start + s.duration);
      this.audioCursor = aidx >= 0 ? aidx : 0;
    }
    this.rebuilding = false;
    void this.pump();
  }

  // --------------------------------------------------------------------------
  // État, statistiques
  // --------------------------------------------------------------------------
  /** Niveau de buffer courant : min des pistes vidéo/audio. */
  bufferLevel(): number {
    if (!this.mse) return 0;
    const t = this.opts.video.currentTime;
    const v = this.mse.bufferedAhead('video', t);
    const a = this.mse.bufferedAhead('audio', t);
    // L'audio peut suivre la vidéo d'un cran pendant le démarrage
    return Math.min(v, a === 0 && v > 0 ? v : a);
  }

  getStats(): EngineStats {
    const current = this.videoLadder[this.opts.abr.current] ?? this.videoLadder[0];
    const playback = this.monitor?.playbackStats;
    return {
      throughputKbps: Math.round(this.estimator.estimate()),
      currentBitrateKbps: Math.round(current.bandwidth / 1000),
      currentResolution: current.height ? `${current.width}×${current.height}` : '—',
      bufferLevelSeconds: this.bufferLevel(),
      startupMs: playback?.startupMs ?? null,
      rebufferCount: playback?.rebufferCount ?? 0,
      rebufferTotalMs: playback?.rebufferTotalMs ?? 0,
      switchCount: this.switchCount,
      droppedFrames: playback?.droppedFrames ?? 0,
      totalFrames: playback?.totalFrames ?? 0,
      segmentsDownloaded: this.segmentsDownloaded,
      playbackSeconds: this.opts.video.currentTime,
      ladderKbps: this.videoLadder.map((r) => Math.round(r.bandwidth / 1000)),
      rebufferEvents: this.monitor?.rebufferEvents ?? [],
      playedPoints: [...this.playedPoints],
      throughputPoints: [...this.throughputPoints],
      bufferPoints: [...this.bufferPoints],
      qoe: this.qoe?.snapshot ?? {
        meanQuality: 0, switchPenalty: 0, rebufferPenalty: 0, qoeLinear: 0,
        segmentsPlayed: 0, playedSeconds: 0, rebufferSeconds: 0, switchCount: 0,
      },
    };
  }

  /** Arrête le moteur (la clôture de télémétrie est à la charge de l'appelant). */
  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.bufferSampler) clearInterval(this.bufferSampler);
    this.bufferSampler = null;
    this.monitor?.stop();
    this.mse?.destroy();
  }
}
