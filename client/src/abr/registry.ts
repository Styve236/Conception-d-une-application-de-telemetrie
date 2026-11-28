// Registre des stratégies ABR (pattern Strategy) — le sélecteur de l'UI
// et le banc d'essai instancient les algorithmes par nom.
// Itération 2 : ajout de BBA, BOLA et MPC (hybride).
import type { AbrStrategy } from '../types.js';
import { ThroughputStrategy } from './throughput-strategy.js';
import { BbaStrategy } from './bba-strategy.js';
import { BolaStrategy } from './bola-strategy.js';
import { MpcStrategy } from './mpc-strategy.js';

export const STRATEGY_REGISTRY: Record<string, () => AbrStrategy> = {
  throughput: () => new ThroughputStrategy(),
  bba: () => new BbaStrategy(),
  bola: () => new BolaStrategy(),
  mpc: () => new MpcStrategy(),
};

export function createStrategy(name: string): AbrStrategy {
  const factory = STRATEGY_REGISTRY[name];
  if (!factory) {
    throw new Error(`Stratégie ABR inconnue : ${name} (disponibles : ${Object.keys(STRATEGY_REGISTRY).join(', ')})`);
  }
  return factory();
}

export function strategyNames(): { name: string; label: string }[] {
  // Instancie une fois pour lire le libellé (les stratégies sont sans état).
  return Object.keys(STRATEGY_REGISTRY).map((name) => {
    const s = STRATEGY_REGISTRY[name]();
    return { name, label: s.label };
  });
}
