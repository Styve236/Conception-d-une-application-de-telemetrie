// Métadonnées d'une session de télémétrie (créée côté collecteur).

export interface SessionMeta {
  algo: string;
  scenario?: string;
  runId?: string;
  video: string;
  baseUrl: string;
}
