// ============================================================================
// Analyse des resultats du banc d'essai (iteration 4)
// ----------------------------------------------------------------------------
// Lit les sessions brutes ecrites par run-scenarios.mjs (results/raw/*.json),
// agrège par (scenario, algorithme) et produit :
//   - results/summary.csv   : tableau plat (une ligne par session)
//   - results/summary.json  : statistiques par cellule + classement global
//   - results/events.csv    : evenements aplatiss (analyse fine / reproductibilite)
//   - results/report.md     : tableaux Markdown prets a coller dans le rapport
//   - results/mesures.xlsx  : classeur Excel (Mesures / Statistiques /
//                             Coupure_2min / Evenements), sans dependance npm
//   - results/excel/*.csv   : memes tableaux en CSV compatible Excel (BOM UTF-8,
//                             separateur « ; » et variante decimal « , »)
//
// Les donnees brutes sont conservees : toute statistique peut etre recalculee
// avec d'autres poids QoE (cf. AMELIORATIONS.md, priorite 1.2).
// ============================================================================
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeXlsx } from './xlsx.mjs';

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
  const sd = Math.sqrt(variance);
  // Intervalle de confiance a 95 % sur la moyenne (loi normale, n >= 2) :
  // 1,96 × écart-type / racine(n). Pour n = 1 on le laisse vide.
  const ci95 = list.length > 1 ? Number((1.96 * sd / Math.sqrt(list.length)).toFixed(3)) : null;
  return {
    n: list.length,
    mean: Number(mean.toFixed(3)),
    sd: Number(sd.toFixed(3)),
    min: list[0],
    median: list.length % 2 ? list[mid] : Number(((list[mid - 1] + list[mid]) / 2).toFixed(3)),
    max: list[list.length - 1],
    ci95,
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

/**
 * CSV directement ouvrable par Excel en francais : BOM UTF-8 (accents) +
 * separateur « ; » (separateur de liste local) + CRLF.
 * @param {boolean} frenchDecimals remplacer le point decimal par une virgule.
 */
function writeExcelCsv(filePath, header, rows, frenchDecimals = false) {
  const cell = (value) => {
    if (value == null) return '';
    if (typeof value === 'number' && Number.isFinite(value)) {
      return frenchDecimals ? String(value).replace('.', ',') : String(value);
    }
    const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const text = [header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n') + '\r\n';
  writeFileSync(filePath, '\uFEFF' + text, 'utf8');
}

/** Colonnes partagees entre la feuille Mesures et le CSV Excel. */
const MEASURE_HEADER = [
  'run_id', 'scenario', 'algorithme', 'repetition', 'complet', 'duree_ms',
  'qoe', 'qualite_moyenne', 'demarrage_ms', 'rebuffers', 'rebuffer_total_ms',
  'switches', 'segments', 'debit_joue_kbps', 'debit_reseau_kbps',
  'frames_perdues', 'coupure_ms', 'type_coupure', 'debit_apres_coupure_kbps',
];

/** Ligne plate d'une session pour Excel. */
function measureRow(r) {
  const cut = r.cut ?? null;
  return [
    r.runId, r.scenario, r.algo, r.repeat, r.result?.complete ? 1 : 0,
    num(r.result?.elapsedMs),
    num(get(r, 'summary.qoe.qoeLinear')),
    num(get(r, 'summary.qoe.meanQuality')),
    num(get(r, 'summary.startupMs')),
    num(get(r, 'summary.rebufferCount')),
    num(get(r, 'summary.rebufferTotalMs')),
    num(get(r, 'summary.switchCount')),
    num(get(r, 'summary.segmentsDownloaded')),
    num(get(r, 'summary.meanPlayedBitrateKbps')),
    num(get(r, 'summary.meanThroughputKbps')),
    num(get(r, 'summary.droppedFrames')),
    cut?.atMs ?? null,
    cut?.kind ?? '',
    cut?.kind === 'cap' ? cut.kbps : null,
  ];
}

/**
 * Compare le comportement du lecteur AVANT et APRES la coupure a 2 min.
 * L'instant exact vient de l'evenement `network_change` injecte par le banc :
 * son horloge est celle de la telemetry, donc les evenements segment/switch/
 * rebuffer sont alignes (l'horloge murale du banc CDP ne l'est pas).
 */
function cutAnalysis(r) {
  const marker = (r.events ?? []).find((e) => e.type === 'network_change');
  const cut = r.cut ?? null;
  const cutMs = num(marker?.payload?.t) ?? cut?.atMs;
  if (cutMs == null) return null;

  const events = r.events ?? [];
  const segments = events.filter((e) => e.type === 'segment' && num(e.payload?.t) != null);
  const before = segments.filter((e) => e.payload.t < cutMs);
  const after = segments.filter((e) => e.payload.t >= cutMs);
  const qoeEvents = events.filter((e) => e.type === 'qoe' && num(e.payload?.t) != null);
  const qoeBefore = qoeEvents.filter((e) => e.payload.t < cutMs).at(-1);
  const qoeAfter = qoeEvents.at(-1);
  const rebufferAfter = events.filter((e) => e.type === 'rebuffer' && e.payload?.t >= cutMs);
  const switchesAfter = events.filter((e) => e.type === 'switch' && e.payload?.t >= cutMs);

  const mean = (list, key) => {
    const values = list.map((e) => num(e.payload?.[key])).filter((v) => v != null);
    return values.length
      ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2))
      : null;
  };

  return {
    run_id: r.runId,
    scenario: r.scenario,
    algorithme: r.algo,
    coupure_ms: cutMs,
    type_coupure: marker?.payload?.offline ? 'blackout' : (cut?.kind ?? 'cap'),
    segments_avant: before.length,
    segments_apres: after.length,
    debit_joue_avant_kbps: mean(before, 'bitrateKbps'),
    debit_joue_apres_kbps: mean(after, 'bitrateKbps'),
    debit_reseau_avant_kbps: mean(before, 'throughputKbps'),
    debit_reseau_apres_kbps: mean(after, 'throughputKbps'),
    switches_apres: switchesAfter.length,
    rebuffers_apres: rebufferAfter.length,
    rebuffer_apres_ms: rebufferAfter.reduce((a, e) => a + (num(e.payload?.durationMs) ?? 0), 0),
    qoe_avant: num(qoeBefore?.payload?.qoeLinear),
    qoe_apres: num(qoeAfter?.payload?.qoeLinear),
  };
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

  // Analyse avant/après coupure, réutilisée par le rapport Markdown et le
  // classeur Excel (les deux doivent afficher exactement les mêmes chiffres).
  const cuts = runs.map(cutAnalysis).filter(Boolean);
  const CUT_HEADER = [
    'run_id', 'scenario', 'algorithme', 'coupure_ms', 'type_coupure',
    'segments_avant', 'segments_apres',
    'debit_joue_avant_kbps', 'debit_joue_apres_kbps',
    'debit_reseau_avant_kbps', 'debit_reseau_apres_kbps',
    'switches_apres', 'rebuffers_apres', 'rebuffer_apres_ms',
    'qoe_avant', 'qoe_apres',
  ];
  const cutRows = cuts.map((c) => CUT_HEADER.map((k) => c[k] ?? null));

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

  if (cuts.length) {
    md.push('## Coupure_2min — avant / après changement réseau');
    md.push('');
    md.push('| Algo | Scénario | Coupure (ms) | Segments avant/après | Débit joué avant → après (kbps) | Débit réseau avant → après (kbps) | Switches après | Rebuffers après (ms) | QoE avant → après |');
    md.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const c of cuts) {
      md.push(
        `| ${c.algorithme} | ${c.scenario} | ${fmt(c.coupure_ms, 0)} |` +
        ` ${c.segments_avant} / ${c.segments_apres} |` +
        ` ${fmt(c.debit_joue_avant_kbps, 0)} → ${fmt(c.debit_joue_apres_kbps, 0)} |` +
        ` ${fmt(c.debit_reseau_avant_kbps, 0)} → ${fmt(c.debit_reseau_apres_kbps, 0)} |` +
        ` ${c.switches_apres} | ${c.rebuffers_apres} (${fmt(c.rebuffer_apres_ms, 0)}) |` +
        ` ${fmt(c.qoe_avant)} → ${fmt(c.qoe_apres)} |`,
      );
    }
    md.push('');
    md.push('> L’instant de coupure provient de l’événement `network_change` injecté ' +
      'dans la télémétrie par le banc CDP (horloge du lecteur). Les mêmes lignes ' +
      'sont dans `excel/avant_apres_coupure.csv` et dans la feuille `Coupure_2min`.');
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
    '(statistiques completes), `events.csv` (evenements), `mesures.xlsx` ' +
    '(classeur Excel : Mesures, Statistiques, Coupure_2min, Evenements), ' +
    '`excel/` (CSV compatibles Excel) et `raw/` (donnees non agrégées).');
  writeFileSync(join(OUT_DIR, 'report.md'), md.join('\n') + '\n');

  // --- 5. Exports directement exploitables dans Excel ------------------------
  const excelDir = join(OUT_DIR, 'excel');
  mkdirSync(excelDir, { recursive: true });

  const measures = runs.map(measureRow);
  writeExcelCsv(join(excelDir, 'mesures.csv'), MEASURE_HEADER, measures);
  // Variante a virgule decimale pour les parametres regionaux francais.
  writeExcelCsv(join(excelDir, 'mesures_fr.csv'), MEASURE_HEADER, measures, true);

  writeExcelCsv(join(excelDir, 'avant_apres_coupure.csv'), CUT_HEADER, cutRows);

  // Statistiques en format long (une ligne par metrique) : pratique pour un
  // tableau croise dynamique, avec intervalles de confiance a 95 %.
  const STAT_HEADER = [
    'scenario', 'algorithme', 'metrique', 'n', 'moyenne', 'ecart_type',
    'min', 'mediane', 'max', 'ic95_bas', 'ic95_haut',
  ];
  const statRows = [];
  for (const c of summary.cells) {
    for (const [name] of FIELDS) {
      const s = c.metrics[name];
      const hasCi = s.mean != null && s.ci95 != null;
      statRows.push([
        c.scenario, c.algo, name, s.n, s.mean, s.sd, s.min, s.median, s.max,
        hasCi ? Number((s.mean - s.ci95).toFixed(3)) : null,
        hasCi ? Number((s.mean + s.ci95).toFixed(3)) : null,
      ]);
    }
  }
  writeExcelCsv(join(excelDir, 'statistiques.csv'), STAT_HEADER, statRows);

  const eventHeader = ['run_id', 'scenario', 'algorithme', 't_ms', 'type', 'payload'];
  const eventRows = [];
  for (const r of runs) {
    for (const e of r.events ?? []) {
      eventRows.push([
        r.runId, r.scenario, r.algo,
        num(e.payload?.t) ?? num(e.ts), e.type, JSON.stringify(e.payload ?? {}),
      ]);
    }
  }
  writeExcelCsv(join(excelDir, 'evenements.csv'), eventHeader, eventRows);

  const xlsxPath = join(OUT_DIR, 'mesures.xlsx');
  writeXlsx(xlsxPath, [
    { name: 'Mesures', rows: [MEASURE_HEADER, ...measures] },
    { name: 'Statistiques', rows: [STAT_HEADER, ...statRows] },
    {
      name: 'Coupure_2min',
      rows: cuts.length
        ? [CUT_HEADER, ...cutRows]
        : [['Information', 'Aucune coupure dans ces resultats — lancer SCENARIOS=cut_120,blackout_120 npm run bench']],
    },
    { name: 'Evenements', rows: [eventHeader, ...eventRows] },
  ]);

  console.log(`[analyze] ${runs.length} sessions → ${summary.cells.length} cellules`);
  console.log(`[analyze] ${join(OUT_DIR, 'report.md')}`);
  console.log(`[analyze] classeur Excel : ${xlsxPath}`);
  console.log(`[analyze] ${cuts.length} coupure(s) analysees : ` +
    `${join(excelDir, 'avant_apres_coupure.csv')}`);
  console.log('[analyze] meilleur QoE moyen : ' +
    (summary.ranking[0]
      ? `${summary.ranking[0].algo} / ${summary.ranking[0].scenario} (${fmt(summary.ranking[0].qoe)})`
      : '—'));
}

main();
