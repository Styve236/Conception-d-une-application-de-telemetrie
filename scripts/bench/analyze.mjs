// ============================================================================
// Analyse des resultats du banc d'essai (iteration 4)
// ----------------------------------------------------------------------------
// Lit les sessions brutes ecrites par run-scenarios.mjs (results/raw/*.json),
// agrège par (scenario, algorithme) et produit :
//   - results/summary.csv   : tableau plat (une ligne par session)
//   - results/summary.json  : statistiques par cellule + classement global
//   - results/events.csv    : evenements aplatiss (analyse fine / reproductibilite)
//   - results/report.md     : tableaux Markdown prets a coller dans le rapport
//
// Les donnees brutes sont conservees : toute statistique peut etre recalculee
// avec d'autres poids QoE (cf. AMELIORATIONS.md, priorite 1.2).
// ============================================================================
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RAW_DIR = process.env.BENCH_OUT ?? join(ROOT, 'results', 'raw');
const OUT_DIR = process.env.BENCH_ANALYZE_OUT ?? join(ROOT, 'results');

/** Valeur d'un chemin imbrique (ex. 'summary.qoe.qoeLinear'). */
function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stats(values) {
  const list = values.filter((v) => v != null).sort((a, b) => a - b);
  if (!list.length) return { n: 0, mean: null, sd: null, min: null, median: null, max: null };
  const mean = list.reduce((a, b) => a + b, 0) / list.length;
  const variance = list.length > 1
    ? list.reduce((a, b) => a + (b - mean) ** 2, 0) / (list.length - 1)
    : 0;
  const mid = Math.floor(list.length / 2);
  return {
    n: list.length,
    mean: Number(mean.toFixed(3)),
    sd: Number(Math.sqrt(variance).toFixed(3)),
    min: list[0],
    median: list.length % 2 ? list[mid] : Number(((list[mid - 1] + list[mid]) / 2).toFixed(3)),
    max: list[list.length - 1],
  };
}

function fmt(value, digits = 2) {
  return value == null ? '—' : Number(value).toFixed(digits);
}

const FIELDS = [
  ['qoe', 'summary.qoe.qoeLinear'],
  ['meanQuality', 'summary.qoe.meanQuality'],
  ['startupMs', 'summary.startupMs'],
  ['rebufferCount', 'summary.rebufferCount'],
  ['rebufferTotalMs', 'summary.rebufferTotalMs'],
  ['switchCount', 'summary.switchCount'],
  ['segments', 'summary.segmentsDownloaded'],
  ['meanBitrateKbps', 'summary.meanPlayedBitrateKbps'],
  ['throughputKbps', 'summary.meanThroughputKbps'],
  ['droppedFrames', 'summary.droppedFrames'],
];

function loadRuns() {
  if (!existsSync(RAW_DIR)) return [];
  return readdirSync(RAW_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(RAW_DIR, f), 'utf8')));
}

function csvCell(value) {
  if (value == null) return '';
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const runs = loadRuns();
  if (!runs.length) {
    console.error(`[analyze] aucun resultat dans ${RAW_DIR} — lancer d'abord npm run bench`);
    process.exitCode = 1;
    return;
  }

  // --- 1. Table plate (CSV) ---------------------------------------------------
  const header = [
    'run_id', 'scenario', 'algo', 'repeat', 'complete', 'elapsed_ms',
    ...FIELDS.map(([name]) => name),
  ];
  const rows = [header.join(',')];
  for (const r of runs) {
    rows.push([
      r.runId, r.scenario, r.algo, r.repeat, r.result?.complete ? 1 : 0,
      r.result?.elapsedMs,
      ...FIELDS.map(([, path]) => num(get(r, path))),
    ].map(csvCell).join(','));
  }
  writeFileSync(join(OUT_DIR, 'summary.csv'), rows.join('\n') + '\n');

  // --- 2. Evenements aplatis --------------------------------------------------
  const eventLines = ['run_id,scenario,algo,ts,type,payload'];
  for (const r of runs) {
    for (const e of r.events ?? []) {
      eventLines.push([
        r.runId, r.scenario, r.algo, e.ts, e.type,
        csvCell(e.payload ?? {}),
      ].map(csvCell).join(','));
    }
  }
  writeFileSync(join(OUT_DIR, 'events.csv'), eventLines.join('\n') + '\n');

  // --- 3. Statistiques par cellule -------------------------------------------
  const groups = new Map();
  for (const r of runs) {
    const key = `${r.scenario}::${r.algo}`;
    if (!groups.has(key)) {
      groups.set(key, { scenario: r.scenario, algo: r.algo, label: r.scenarioLabel, values: {} });
    }
    const g = groups.get(key);
    for (const [name, path] of FIELDS) {
      (g.values[name] ??= []).push(num(get(r, path)));
    }
    (g.values.completion ??= []).push(r.result?.complete ? 1 : 0);
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    runs: runs.length,
    scenarios: [...new Set(runs.map((r) => r.scenario))],
    algorithms: [...new Set(runs.map((r) => r.algo))],
    cells: [...groups.values()].map((g) => {
      const metrics = {};
      for (const [name] of FIELDS) metrics[name] = stats(g.values[name] ?? []);
      metrics.completion = stats(g.values.completion ?? []);
      return { scenario: g.scenario, algo: g.algo, label: g.label, metrics };
    }),
  };
  summary.ranking = [...summary.cells]
    .filter((c) => c.metrics.qoe.mean != null)
    .sort((a, b) => b.metrics.qoe.mean - a.metrics.qoe.mean)
    .map((c, i) => ({ rank: i + 1, scenario: c.scenario, algo: c.algo, qoe: c.metrics.qoe.mean }));
  writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));

  // --- 4. Rapport Markdown ----------------------------------------------------
  const md = [];
  md.push("# Resultats du banc d'essai ABR");
  md.push('');
  md.push(`Genere le ${summary.generatedAt} — ${runs.length} session(s), ` +
    `${summary.scenarios.length} scenario(s), ${summary.algorithms.length} algorithme(s).`);
  md.push('');
  md.push('> QoE = modele lineaire de Yin et al. (1..5). Les penalites sont ' +
    'exportees separemment dans `summary.json` pour re-pondération a posteriori.');
  md.push('');

  for (const scenario of summary.scenarios) {
    const cells = summary.cells.filter((c) => c.scenario === scenario);
    md.push(`## ${scenario} — ${cells[0]?.label ?? ''}`);
    md.push('');
    md.push('| Algo | n | QoE (moy ± écart-type) | Demarrage (ms) | Rebuffers | Switches | Debit joué (kbps) | Segments |');
    md.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const c of cells) {
      const m = c.metrics;
      md.push(
        `| ${c.algo} | ${m.qoe.n} | ${fmt(m.qoe.mean)} ± ${fmt(m.qoe.sd)} |` +
        ` ${fmt(m.startupMs.mean, 0)} | ${fmt(m.rebufferCount.mean, 1)} |` +
        ` ${fmt(m.switchCount.mean, 1)} | ${fmt(m.meanBitrateKbps.mean, 0)} |` +
        ` ${fmt(m.segments.mean, 0)} |`,
      );
    }
    md.push('');
  }

  md.push('## Classement global (par QoE moyenne)');
  md.push('');
  md.push('| Rang | Scenario | Algorithme | QoE |');
  md.push('|---:|---|---|---:|');
  for (const r of summary.ranking) {
    md.push(`| ${r.rank} | ${r.scenario} | ${r.algo} | ${fmt(r.qoe)} |`);
  }
  md.push('');
  md.push('Fichiers : `summary.csv` (une ligne par session), `summary.json` ' +
    '(statistiques completes), `events.csv` (evenements), `raw/` (donnees non agrégées).');
  writeFileSync(join(OUT_DIR, 'report.md'), md.join('\n') + '\n');

  console.log(`[analyze] ${runs.length} sessions → ${summary.cells.length} cellules`);
  console.log(`[analyze] ${join(OUT_DIR, 'report.md')}`);
  console.log('[analyze] meilleur QoE moyen : ' +
    (summary.ranking[0]
      ? `${summary.ranking[0].algo} / ${summary.ranking[0].scenario} (${fmt(summary.ranking[0].qoe)})`
      : '—'));
}

main();
