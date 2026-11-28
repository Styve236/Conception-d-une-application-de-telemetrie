// ============================================================================
// Calcul de QoE côté client.
// ----------------------------------------------------------------------------
// Modèle implémenté (itération 1) : score linéaire de type Yin et al. (2015)
//   QoE = q̄ − μs · Σ|Δq|/N − ηr · (rebuffer_total / durée jouée)
// avec q ∈ [1, 5] (échelle MOS) obtenu par mapping logarithmique du débit :
//   q(bw) = 1 + 4 · ln(bw/bw_min) / ln(bw_max/bw_min)
// Les composantes (qualité moyenne, pénalité switches, pénalité rebuffer) sont
// exportées séparément pour pouvoir re-pondérer a posteriori dans le rapport.
// L'approximation ITU-T P.1203 (STS par table résolution/débit) est ajoutée
// dans une itération suivante (elle nécessite une table par codec).
// ============================================================================
export interface QoeWeights {
  /** Pénalité par unité MOS de changement de qualité (par switch). */
  switch: number;
  /** Pénalité par seconde de rebuffering (normalisée par la durée jouée). */
  rebuffer: number;
}

export const DEFAULT_QOE_WEIGHTS: QoeWeights = { switch: 0.1, rebuffer: 5 };

export interface QoeSnapshot {
  /** Qualité moyenne jouée, échelle MOS [1..5]. */
  meanQuality: number;
  /** Pénalité totale des changements de qualité. */
  switchPenalty: number;
  /** Pénalité totale du rebuffering. */
  rebufferPenalty: number;
  /** Score composite linéaire, borné à [0..5]. */
  qoeLinear: number;
  segmentsPlayed: number;
  playedSeconds: number;
  rebufferSeconds: number;
  switchCount: number;
}

export class QoeTracker {
  private qualities: number[] = [];        // q_i par segment vidéo lu
  private switchMagnitudeAcc = 0;         // Σ|Δq|
  private rebufferSecondsAcc = 0;

  constructor(
    /** Échelle des débits vidéo disponibles (kbps), triée croissante. */
    private readonly ladderKbps: number[],
    private readonly segmentDurationSec: number,
    private readonly weights: QoeWeights = DEFAULT_QOE_WEIGHTS,
  ) {}

  /** Mapping débit (kbps) → qualité MOS [1..5] (mapping logarithmique). */
  qualityOf(bitrateKbps: number): number {
    const min = this.ladderKbps[0] ?? 100;
    const max = this.ladderKbps[this.ladderKbps.length - 1] ?? min * 10;
    if (bitrateKbps <= min) return 1;
    if (bitrateKbps >= max) return 5;
    const clamped = Math.min(Math.max(bitrateKbps, min), max);
    return 1 + (4 * Math.log(clamped / min)) / Math.log(max / min);
  }

  /** Signale la lecture d'un segment vidéo au débit donné. */
  noteSegment(bitrateKbps: number): void {
    const q = this.qualityOf(bitrateKbps);
    const last = this.qualities.length ? this.qualities[this.qualities.length - 1] : null;
    if (last !== null) this.switchMagnitudeAcc += Math.abs(q - last);
    this.qualities.push(q);
  }

  /** Signale un rebuffering (durée en secondes). */
  noteRebuffer(seconds: number): void {
    this.rebufferSecondsAcc += Math.max(0, seconds);
  }

  get snapshot(): QoeSnapshot {
    const n = this.qualities.length;
    const meanQuality = n ? this.qualities.reduce((a, b) => a + b, 0) / n : 0;
    const playedSeconds = n * this.segmentDurationSec;
    // Pénalités normalisées par la durée jouée (comparables entre sessions)
    const rebufferPenalty = playedSeconds > 0
      ? this.weights.rebuffer * (this.rebufferSecondsAcc / playedSeconds)
      : 0;
    const switchPenalty = n > 0
      ? this.weights.switch * this.switchMagnitudeAcc / n * 2
      : 0;
    const qoeLinear = Math.max(0, meanQuality - switchPenalty - rebufferPenalty);
    return {
      meanQuality: Number(meanQuality.toFixed(3)),
      switchPenalty: Number(switchPenalty.toFixed(3)),
      rebufferPenalty: Number(rebufferPenalty.toFixed(3)),
      qoeLinear: Number(qoeLinear.toFixed(3)),
      segmentsPlayed: n,
      playedSeconds: Number(playedSeconds.toFixed(1)),
      rebufferSeconds: Number(this.rebufferSecondsAcc.toFixed(2)),
      switchCount: this.qualities.length
        ? this.qualities.reduce((acc, q, i) => acc + (i > 0 && q !== this.qualities[i - 1] ? 1 : 0), 0)
        : 0,
    };
  }
}
