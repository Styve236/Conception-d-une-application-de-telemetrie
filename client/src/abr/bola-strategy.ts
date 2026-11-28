// Stratégie ABR BOLA (Buffer Occupancy based Lyapunov Algorithm).
// Spiteri, Urgaonkar, Sitaraman (INFOCOM 2016 / IEEE-ACM ToN 2020),
// "BOLA: Near-Optimal Bitrate Adaptation for Online Videos".
//
// Formulation (eq. 10–11 du papier) : télécharger le prochain segment au
// rendu m qui maximise le ratio
//        score(m) = ( V·υ(m) + V·γ·p − Q ) / S(m)
// où :
//   - υ(m) : utilité du rendu m (logarithmique, normalisée à [0,1] ici ;
//     le papier utilise υ(m) = ln(S(m)/S(1))),
//   - γ    : poids de pénalité du rebuffering (le papier prend γ·p = 5),
//   - p    : durée d'un segment, s,
//   - Q    : niveau de buffer courant exprimé en SEGMENTS (= buffer_s / p),
//   - S(m) : taille du segment m en bits (ici bande passante × p, CBR),
//   - V    : paramètre de contrôle Lyapunov, borné par le Théorème 1 :
//            V = (Qmax − 1) / (υ(M) + γ·p)  avec Qmax en segments.
// BOLA ne nécessite AUCUNE prédiction de débit : le buffer seul suffit
// (le papier le démontre via l'optimisation Lyapunov sur renouvellements).
// Le cas « tous les scores négatifs » du papier (Q > V(υ(M)+γ·p), buffer
// plein) est résolu comme dans dash.js BolaRule.js : on prend l'argmax quand
// même — le score ≈ −Q/S(m) favorise alors le rendu le plus élevé, et la
// boucle du moteur gère la vraie pause de téléchargement (aucune requête
// quand le buffer a atteint son objectif).
import type { AbrContext, AbrDecision, AbrStrategy, Representation } from '../types.js';

export class BolaStrategy implements AbrStrategy {
  readonly name = 'bola';
  readonly label = 'BOLA — Lyapunov (Spiteri 2016)';

  /** @param gammaP poids du rebuffering multiplié par la durée de segment (γ·p = 5 dans le papier). */
  constructor(private readonly gammaP = 5) {}

  choose(ctx: AbrContext, ladder: Representation[]): AbrDecision {
    const p = ctx.segmentDurationSec;
    const q = ctx.bufferLevelSeconds / p;                    // buffer en segments
    const qMax = ctx.targetBufferSeconds / p;                // objectif, en segments

    // Utilités log normalisées : υ(1) = 0, υ(M) = 1.
    const sMin = ladder[0].bandwidth;
    const sMax = ladder[ladder.length - 1].bandwidth;
    const logSpan = Math.log(sMax / sMin);
    const utilities = ladder.map((r) => (logSpan > 0 ? Math.log(r.bandwidth / sMin) / logSpan : 1));

    // Théorème 1 : 0 < V ≤ (Qmax − 1) / (υ(M) + γ·p), υ(M) = 1 après normalisation.
    const V = Math.max((qMax - 1) / (1 + this.gammaP), 0.1);

    // Argmax systématique du score BOLA (comme l'implémentation de référence
    // dash.js BolaRule.js) — Y COMPRIS quand tous les scores sont négatifs
    // (buffer au-dessus du seuil théorique de « no-download » du papier) :
    // le score ≈ −Q/S(m) est alors maximal pour le rendu le plus élevé, ce
    // qui est le comportement voulu (buffer plein → meilleur rendu).
    // La vraie pause de téléchargement est gérée par la boucle du moteur
    // (aucune requête quand le buffer a atteint son objectif).
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestIndex = ctx.currentIndex;
    ladder.forEach((rep, i) => {
      const sizeBits = rep.bandwidth * p;                   // S(m) ≈ débit × durée
      const score = (V * utilities[i] + V * this.gammaP - q) / sizeBits;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    });
    return {
      index: bestIndex,
      reason: `BOLA argmax (buffer ${ctx.bufferLevelSeconds.toFixed(1)}s, Q=${q.toFixed(1)} seg, V=${V.toFixed(1)}, rendu ${Math.round(ladder[bestIndex].bandwidth / 1000)}k)`,
    };
  }
}
