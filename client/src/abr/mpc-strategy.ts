// Stratégie ABR MPC (Model Predictive Control) « robuste ».
// Yin, Sekar, Sinha, Zhang, Qian (HotNets 2014 / SIGCOMM 2015),
// "A Control-Theoretic Approach to Rate Adaptive Streaming Algorithms".
//
// MPC regarde les K prochains segments et choisit la séquence de rendus qui
// maximise le QoE cumulé prédit :
//    Σ_n [ q(R_n) − μ·T_n − λ·|R_n − R_{n−1}| ]
// avec :
//   - q(R)  : qualité linéaire du rendu (Mbps),
//   - T_n   : temps de rebuffering prédit = max(0, d_n − b_n),
//   - d_n   : temps de téléchargement prédit = taille / débit prédit + latence,
//   - b_n   : buffer au début du téléchargement n,
//   - μ, λ  : poids rebuffering / lissage (4.3 et 1.0, valeurs standards
//             issues de l'étude utilisateur du papier, reprises par
//             Pensieve — Mao et al. 2017).
// « Robuste » (robustMPC du papier) : le débit futur est prédit par la
// moyenne HARMONIQUE des 5 derniers échantillons mesurés — conservatrice,
// une seule requête lente fait chuter la prédiction.
// Recherche exhaustive sur la fenêtre (échelle ≤ 5 rendus × 5 pas = 5^5 =
// 3125 séquences — trivial pour un navigateur, appelée 1 fois par segment).
import type { AbrContext, AbrDecision, AbrStrategy, Representation } from '../types.js';

/** Poids du QoE MPC (unités : qualité en Mbps, temps en s). */
export interface MpcWeights {
  /** Pénalité par seconde de rebuffering prédit (μ = 4.3 dans le papier). */
  rebufferPerSecond: number;
  /** Pénalité par Mbps d'écart entre rendus consécutifs (λ = 1.0). */
  switchPerMbps: number;
}

export const DEFAULT_MPC_WEIGHTS: MpcWeights = { rebufferPerSecond: 4.3, switchPerMbps: 1.0 };

/** Moyenne harmonique des k derniers échantillons (prédiction robuste). */
function harmonicMean(samples: number[], k: number): number {
  const s = samples.slice(-k).filter((v) => v > 0);
  if (!s.length) return 0;
  return s.length / s.reduce((acc, v) => acc + 1 / v, 0);
}

export class MpcStrategy implements AbrStrategy {
  readonly name = 'mpc';
  readonly label = 'MPC — contrôle prédictif (Yin 2015)';

  constructor(
    private readonly horizon = 5,
    private readonly weights: MpcWeights = DEFAULT_MPC_WEIGHTS,
  ) {}

  choose(ctx: AbrContext, ladder: Representation[]): AbrDecision {
    // Sans mesure de débit (démarrage à froid), MPC n'a pas de modèle → rester.
    if (ctx.isColdStart || ctx.throughputKbps <= 0) {
      return { index: ctx.currentIndex, reason: 'MPC démarrage à froid (aucune prédiction de débit)' };
    }

    // --- Modèle de prédiction -------------------------------------------------
    const predictedKbps = harmonicMean(ctx.throughputSamplesKbps, 5) || ctx.throughputKbps;
    const predictedMbps = predictedKbps / 1000;
    const latencySec = ctx.latencyMs / 1000;                  // TTFB lissé (EMA)
    const p = ctx.segmentDurationSec;                         // durée d'un segment, s
    // IMPORTANT : bandwidth est en bits/s (attribut MPD @bandwidth). On le
    // convertit en Mbps pour qu'il soit homogène avec predictedMbps, μ (s) et
    // λ (Mbps). Une ancienne version utilisait des kbps ici, ce qui rendait le
    // temps de téléchargement prédit ~1000× trop grand et inversait la décision.
    const ratesMbps = ladder.map((r) => r.bandwidth / 1_000_000);
    const M = ladder.length;

    // --- Recherche exhaustive : énumération récursive des séquences -----------
    // État simulé : buffer courant (s) + rendu précédent (Mbps).
    const startBuffer = ctx.bufferLevelSeconds;
    const startPrevMbps = ratesMbps[ctx.currentIndex] ?? ratesMbps[0];

    /** QoE cumulé d'une séquence complète — retour par continuation. */
    const step = (
      n: number,
      buffer: number,
      prevMbps: number,
      first: number,
      qoe: number,
    ): number => {
      if (n >= this.horizon) return qoe;
      let best = Number.NEGATIVE_INFINITY;
      for (let m = 0; m < M; m++) {
        const rate = ratesMbps[m];
        const downloadSec = (rate * p) / predictedMbps + latencySec; // d_n
        const rebuffer = Math.max(0, downloadSec - buffer);          // T_n
        const nextBuffer = Math.max(buffer - downloadSec, 0) + p;    // b_{n+1}
        const nextQoe = qoe + rate
          - this.weights.rebufferPerSecond * rebuffer
          - this.weights.switchPerMbps * Math.abs(rate - prevMbps);
        const total = step(n + 1, nextBuffer, rate, n === 0 ? m : first, nextQoe);
        if (total > best) best = total;
      }
      return best;
    };

    // Le premier pas détermine la décision ; on garde l'argmax exact.
    let bestQoe = Number.NEGATIVE_INFINITY;
    let bestFirst = ctx.currentIndex;
    for (let m = 0; m < M; m++) {
      const rate = ratesMbps[m];
      const downloadSec = (rate * p) / predictedMbps + latencySec;
      const rebuffer = Math.max(0, downloadSec - startBuffer);
      const nextBuffer = Math.max(startBuffer - downloadSec, 0) + p;
      const qoe0 = rate
        - this.weights.rebufferPerSecond * rebuffer
        - this.weights.switchPerMbps * Math.abs(rate - startPrevMbps);
      const total = step(1, nextBuffer, rate, m, qoe0);
      if (total > bestQoe) {
        bestQoe = total;
        bestFirst = m;
      }
    }

    return {
      index: bestFirst,
      reason: `MPC horizon ${this.horizon} (prédiction ${Math.round(predictedKbps)} kbps, QoE simulé ${bestQoe.toFixed(2)})`,
    };
  }
}
