// ============================================================================
// ABR Manager — enveloppe commune aux stratégies (pattern Strategy) :
//  - hystérésis anti-oscillation : une montée doit être confirmée par deux
//    décisions consécutives identiques + respecter un temps de séjour minimum ;
//    une descente est appliquée immédiatement (priorité à éviter le rebuffering)
//  - gestion du démarrage à froid (déléguée aux stratégies via AbrContext)
//  - journal des switches pour la télémétrie
// ============================================================================
import type { AbrContext, AbrDecision, AbrStrategy, Representation } from '../types.js';

export interface AbrManagerOptions {
  /** Temps de lecture minimum entre deux switches, s (anti-zapping de qualité). */
  minDwellSeconds: number;
}

export const DEFAULT_ABR_OPTIONS: AbrManagerOptions = { minDwellSeconds: 4 };

export class AbrManager {
  private currentIndex = 0;
  private lastSwitchAtSeconds = -Infinity;
  /** Index de montée en attente de confirmation (hystérésis). */
  private pendingUpIndex: number | null = null;

  constructor(
    private readonly strategy: AbrStrategy,
    private readonly options: AbrManagerOptions = DEFAULT_ABR_OPTIONS,
  ) {}

  get name(): string {
    return this.strategy.name;
  }
  get label(): string {
    return this.strategy.label;
  }
  get current(): number {
    return this.currentIndex;
  }

  /** Réinitialise l'état (nouvelle session / seek). */
  reset(index = 0): void {
    this.currentIndex = index;
    this.lastSwitchAtSeconds = -Infinity;
    this.pendingUpIndex = null;
  }

  /**
   * Décision de rendu pour le prochain segment, hystérésis appliqué.
   * Retourne l'index final à utiliser (peut rester sur le rendu courant).
   */
  choose(ctx: AbrContext, ladder: Representation[]): AbrDecision & { switched: boolean } {
    const raw = this.strategy.choose(ctx, ladder);
    const now = ctx.elapsedSeconds;

    const applySwitch = (index: number, reason: string): AbrDecision & { switched: boolean } => {
      this.currentIndex = index;
      this.lastSwitchAtSeconds = now;
      this.pendingUpIndex = null;
      return { index, reason, switched: true };
    };

    // --- Montée demandée : hystérésis (confirmation + temps de séjour) -------
    if (raw.index > this.currentIndex) {
      if (this.pendingUpIndex !== raw.index) {
        // 1re demande de montée : enregistrer, rester sur le rendu courant
        this.pendingUpIndex = raw.index;
        return {
          index: this.currentIndex,
          reason: `${raw.reason} — montée différée (hystérésis)`,
          switched: false,
        };
      }
      if (now - this.lastSwitchAtSeconds < this.options.minDwellSeconds) {
        return {
          index: this.currentIndex,
          reason: `${raw.reason} — montée bloquée (temps de séjour < ${this.options.minDwellSeconds}s)`,
          switched: false,
        };
      }
      return applySwitch(raw.index, raw.reason);
    }

    // --- Descente demandée : immédiate (sécurité anti-rebuffering) -----------
    if (raw.index < this.currentIndex) {
      return applySwitch(raw.index, raw.reason);
    }

    // --- Pas de changement ---------------------------------------------------
    this.pendingUpIndex = null;
    return { index: this.currentIndex, reason: raw.reason, switched: false };
  }
}
