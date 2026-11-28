// Stratégie ABR basée débit (throughput-based).
// Principe : choisir le plus haut rendu dont le débit encodé reste sous
// une fraction η du débit réseau estimé (η < 1 : marge de sécurité).
// L'estimation (moyenne harmonique sur fenêtre glissante) est naturellement
// conservatrice : une seule requête lente fait chuter l'estimation.
import type { AbrContext, AbrDecision, AbrStrategy, Representation } from '../types.js';

export class ThroughputStrategy implements AbrStrategy {
  readonly name = 'throughput';
  readonly label = 'Débit (fenêtre glissante)';

  /** @param eta marge de sécurité appliquée au débit estimé (0 < η ≤ 1). */
  constructor(private readonly eta = 0.9) {}

  choose(ctx: AbrContext, ladder: Representation[]): AbrDecision {
    const thr = ctx.throughputKbps;

    // Démarrage à froid : pas d'échantillon → rester sur le rendu courant (bas).
    if (ctx.isColdStart || thr <= 0) {
      return { index: ctx.currentIndex, reason: `démarrage à froid (thr=${Math.round(thr)}kbps)` };
    }

    // Plus haut rendu dont le débit ≤ η·thr (ladder trié par bande passante croissante).
    let best = 0;
    for (let i = 0; i < ladder.length; i++) {
      if (ladder[i].bandwidth / 1000 <= this.eta * thr) best = i;
    }

    const chosenKbps = Math.round(ladder[best].bandwidth / 1000);
    return { index: best, reason: `thr=${Math.round(thr)}kbps, η·thr=${Math.round(this.eta * thr)} → ${chosenKbps}kbps` };
  }
}
