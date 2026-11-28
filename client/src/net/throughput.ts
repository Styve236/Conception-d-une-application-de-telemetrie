// ============================================================================
// Estimation du débit réseau (throughput) :
//  - moyenne mobile exponentielle (EMA) — réagit vite, sensible aux pics
//  - moyenne harmonique sur fenêtre glissante — conservatrice, utilisée par
//    défaut par l'ABR (une seule requête lente suffit à faire chuter l'estimation)
// + estimation EMA de la latence (TTFB des segments).
// ============================================================================
export class ThroughputEstimator {
  /** Échantillons de débit (un par segment), kbps. */
  private readonly samples: number[] = [];
  private latencyEmaMs = 0;

  constructor(
    private readonly windowSize = 6,
    private readonly alphaThroughput = 0.2,
    private readonly alphaLatency = 0.3,
  ) {}

  /** Enregistre le débit mesuré d'un segment (kbps). */
  push(kbps: number): void {
    if (!Number.isFinite(kbps) || kbps <= 0) return;
    this.samples.push(kbps);
    if (this.samples.length > this.windowSize) this.samples.shift();
  }

  /** Enregistre la latence (TTFB) d'un segment, ms. */
  pushLatency(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    // EMA : l = α·x + (1−α)·l (lissage classique)
    this.latencyEmaMs = this.latencyEmaMs === 0 ? ms : this.alphaLatency * ms + (1 - this.alphaLatency) * this.latencyEmaMs;
  }

  /** Dernier échantillon brut, kbps (undefined si aucun). */
  get last(): number | undefined {
    return this.samples.length ? this.samples[this.samples.length - 1] : undefined;
  }

  /** Nombre d'échantillons enregistrés (utile pour le démarrage à froid). */
  get count(): number {
    return this.samples.length;
  }

  /** Copie des échantillons bruts, kbps. */
  get raw(): number[] {
    return [...this.samples];
  }

  /** Moyenne harmonique des k derniers échantillons, kbps (undefined si aucun). */
  harmonic(k = this.windowSize): number | undefined {
    const s = this.samples.slice(-k).filter((v) => v > 0);
    if (!s.length) return undefined;
    return s.length / s.reduce((acc, v) => acc + 1 / v, 0);
  }

  /** Moyenne mobile exponentielle, kbps (undefined si aucun échantillon). */
  ema(): number | undefined {
    if (!this.samples.length) return undefined;
    let value = this.samples[0];
    for (let i = 1; i < this.samples.length; i++) {
      value = this.alphaThroughput * this.samples[i] + (1 - this.alphaThroughput) * value;
    }
    return value;
  }

  /** Latence (TTFB) lissée, ms. */
  get latencyMs(): number {
    return this.latencyEmaMs;
  }

  /** Estimation courante : moyenne harmonique par défaut, EMA en secours. */
  estimate(): number {
    return this.harmonic() ?? this.ema() ?? 0;
  }
}
