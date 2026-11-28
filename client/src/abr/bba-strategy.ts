// Stratégie ABR basée buffer (BBA — Buffer-Based Approach).
// Huang, Sepanjdar, Junjie, Bhat, Wang (SIGCOMM 2014), "A Buffer-Based
// Approach to Rate Adaptation in Adaptive Streaming Systems".
//
// Principe : ne PAS prédire le débit réseau, mais mapper directement le
// niveau de buffer sur le débit à télécharger (le buffer est vu comme un
// "résumé" de tout l'historique réseau passé).
//   - réservoir (reservoir) : sous ce seuil, toujours le rendu le plus bas
//     (priorité absolue à éviter le rebuffering) ;
//   - coussin (cushion) : interpolation linéaire du débit cible entre le
//     rendu le plus bas et le plus haut ;
//   - au-delà : rendu maximal.
// Le papier utilise réservoir = 5 s et coussin = 15 s avec un lecteur à 30 s
// de buffer ; ici le coussin s'étale jusqu'à l'objectif de buffer du lecteur
// (targetBufferSeconds) pour rester cohérent avec l'UI (15/30/60 s).
import type { AbrContext, AbrDecision, AbrStrategy, Representation } from '../types.js';

export class BbaStrategy implements AbrStrategy {
  readonly name = 'bba';
  readonly label = 'BBA — buffer (Huang 2014)';

  /**
   * @param reservoirSeconds niveau de buffer sous lequel on force le rendu
   *        le plus bas (5 s dans le papier).
   */
  constructor(private readonly reservoirSeconds = 5) {}

  choose(ctx: AbrContext, ladder: Representation[]): AbrDecision {
    const buffer = ctx.bufferLevelSeconds;
    const rMin = ladder[0].bandwidth;                       // bits/s
    const rMax = ladder[ladder.length - 1].bandwidth;
    const reservoir = Math.min(this.reservoirSeconds, ctx.targetBufferSeconds / 2);
    // Coussin : de la fin du réservoir jusqu'à l'objectif de buffer.
    const cushion = Math.max(1, ctx.targetBufferSeconds - reservoir);

    // --- Réservoir : sécurité maximale --------------------------------------
    if (buffer <= reservoir) {
      return { index: 0, reason: `BBA réservoir (buffer ${buffer.toFixed(1)}s ≤ ${reservoir.toFixed(0)}s)` };
    }

    // --- Coussin : interpolation linéaire débit cible = f(buffer) -----------
    const fraction = Math.min(1, (buffer - reservoir) / cushion);
    const targetRate = rMin + fraction * (rMax - rMin);

    // Plus haut rendu dont le débit reste sous la cible interpolée.
    let index = 0;
    for (let i = 1; i < ladder.length; i++) {
      if (ladder[i].bandwidth <= targetRate) index = i;
    }

    const reason = buffer >= reservoir + cushion
      ? `BBA plateau haut (buffer ${buffer.toFixed(1)}s ≥ ${(reservoir + cushion).toFixed(0)}s)`
      : `BBA coussin ${(fraction * 100).toFixed(0)} % (buffer ${buffer.toFixed(1)}s → ${Math.round(targetRate / 1000)} kbps)`;
    return { index, reason };
  }
}
