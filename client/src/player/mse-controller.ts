// ============================================================================
// Contrôleur MSE (W3C Media Source Extensions) — écrit à la main :
//  - MediaSource + SourceBuffer vidéo/audio
//  - appendBuffer sérialisés par piste (spec MSE : un seul append à la fois
//    par SourceBuffer, asynchrone, terminé sur l'événement updateend)
//  - niveau de buffer = durée disponible après la tête de lecture (buffered)
//  - commutation de qualité : on ré-insère le segment d'init du nouveau rendu
//    (CMAF chunk switching, ISO/IEC 23000-19) avant ses segments média
//  - rebuild complet lors d'un seek (approche simple et robuste pour un
//    lecteur pédagogique : on recrée la MediaSource)
// ============================================================================
import type { TrackKind } from '../types.js';

/** Attend un événement une fois (aborté proprement en cas d'erreur). */
function waitForEvent(target: EventTarget, event: string, errorEvent?: string, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Délai dépassé en attendant ${event}`));
    }, timeoutMs);
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error(`Événement ${errorEvent ?? 'error'} sur ${String(target)}`)); };
    function cleanup() {
      clearTimeout(timer);
      target.removeEventListener(event, onOk);
      if (errorEvent) target.removeEventListener(errorEvent, onErr);
    }
    target.addEventListener(event, onOk);
    if (errorEvent) target.addEventListener(errorEvent, onErr);
  });
}

export class MseController {
  private mediaSource: MediaSource | null = null;
  private videoSb: SourceBuffer | null = null;
  private audioSb: SourceBuffer | null = null;
  private objectUrl: string | null = null;
  /** Files d'appends sérialisées, une par SourceBuffer. */
  private readonly queues = new Map<SourceBuffer, Promise<void>>();

  constructor(private readonly video: HTMLVideoElement) {}

  /** Vérifie le support des types MIME (spec MSE : MediaSource.isTypeSupported). */
  static isSupported(mime: string): boolean {
    return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime);
  }

  /**
   * Attache une MediaSource à l'élément <video> et crée les SourceBuffer
   * pour les pistes vidéo/audio.
   */
  async attach(videoMime: string, audioMime: string): Promise<void> {
    if (!MseController.isSupported(videoMime)) {
      throw new Error(`Type non supporté par MSE : ${videoMime}`);
    }
    if (audioMime && !MseController.isSupported(audioMime)) {
      throw new Error(`Type non supporté par MSE : ${audioMime}`);
    }

    this.destroy(); // au cas où une session précédente est encore attachée

    const ms = new MediaSource();
    this.objectUrl = URL.createObjectURL(ms);
    this.video.src = this.objectUrl;
    this.video.load();

    // La création des SourceBuffer n'est possible qu'après sourceopen (spec MSE)
    await waitForEvent(ms, 'sourceopen');
    this.mediaSource = ms;
    this.videoSb = ms.addSourceBuffer(videoMime);   // mode "segments" par défaut
    this.audioSb = audioMime ? ms.addSourceBuffer(audioMime) : null;
  }

  /** Durée du média (spec MSE : MediaSource.duration). */
  setDuration(seconds: number): void {
    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      this.mediaSource.duration = seconds;
    }
  }

  /**
   * Ajoute des données binaires (init ou segment fMP4) à un SourceBuffer.
   * Les appends sont sérialisés par piste : chaque append attend updateend.
   */
  async append(track: TrackKind, data: ArrayBuffer): Promise<void> {
    const sb = track === 'video' ? this.videoSb : this.audioSb;
    if (!sb) throw new Error(`Pas de SourceBuffer pour la piste ${track}`);
    if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
      throw new Error(`MediaSource non ouvert (state=${this.mediaSource?.readyState ?? 'detached'})`);
    }

    const run = async (): Promise<void> => {
      // appendBuffer est asynchrone (spec MSE §3.5) : attendre updateend,
      // et rejeter sur l'événement error du SourceBuffer.
      sb.appendBuffer(data);
      await waitForEvent(sb, 'updateend', 'error');
    };

    // Sérialisation par SourceBuffer (une opération à la fois, spec MSE)
    const previous = this.queues.get(sb) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.queues.set(sb, next);
    return next;
  }

  private bufferAheadOf(sb: SourceBuffer | null, currentTime: number): number {
    if (!sb || sb.buffered.length === 0) return 0;
    // Cherche la plage buffered contenant la tête de lecture (spec MSE : buffered)
    for (let i = 0; i < sb.buffered.length; i++) {
      const start = sb.buffered.start(i);
      const end = sb.buffered.end(i);
      if (currentTime >= start - 0.25 && currentTime <= end) {
        return Math.max(0, end - currentTime);
      }
    }
    // Tête hors des plages : la plus proche devant (lecture après seek)
    let closest = 0;
    for (let i = 0; i < sb.buffered.length; i++) {
      if (sb.buffered.start(i) > currentTime) closest = Math.max(closest, 0);
    }
    return 0;
  }

  /** Niveau de buffer d'une piste : secondes disponibles après currentTime. */
  bufferedAhead(track: TrackKind, currentTime: number): number {
    const sb = track === 'video' ? this.videoSb : this.audioSb;
    return this.bufferAheadOf(sb, currentTime);
  }

  /** Fin de la dernière plage bufferée d'une piste (s), -1 si vide. */
  bufferedEnd(track: TrackKind): number {
    const sb = track === 'video' ? this.videoSb : this.audioSb;
    if (!sb || sb.buffered.length === 0) return -1;
    return sb.buffered.end(sb.buffered.length - 1);
  }

  /** Détache la MediaSource (fin de session, seek, erreur). */
  destroy(): void {
    for (const [sb, queue] of this.queues) {
      queue.catch(() => undefined); // éviter les promesses rejetées non traitées
      try { if (!sb.updating) sb.abort(); } catch { /* déjà détaché */ }
      void sb;
    }
    this.queues.clear();
    if (this.mediaSource) {
      try { if (this.mediaSource.readyState === 'open') this.mediaSource.endOfStream(); } catch { /* noop */ }
      this.mediaSource = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.videoSb = null;
    this.audioSb = null;
  }
}
