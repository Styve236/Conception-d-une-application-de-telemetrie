// ============================================================================
// Banc d'essai reseau automatise (iteration 4)
// ----------------------------------------------------------------------------
// Pour chaque (scenario x algorithme x repetition) :
//   1. ouvre un onglet headless (CDP, cf. cdp.mjs) ;
//   2. applique un profil reseau (debit, latence, perte, coupure) ;
//   3. lance le lecteur ?auto=1 avec un runId unique ;
//   4. attend la fin (document.title = BENCH:DONE) ou BENCH_MAX_MS, puis
//      clote proprement la session (bouton Arreter) ;
//   5. recupere la session complete (resume + evenements) via l'API admin et
//      l'ecrit dans results/raw/<runId>.json.
//
// Usage :
//   node scripts/bench/run-scenarios.mjs
//   BASE_URL=http://localhost:3001 BUFFER=30 REPEATS=3 ALGOS=throughput,bola \
//     SCENARIOS=stable_high,drop node scripts/bench/run-scenarios.mjs
//
// Variables d'environnement :
//   ADMIN_PASSWORD  mot de passe admin (defaut « admin » en dev)
//   BASE_URL        origine du service (defaut http://localhost:3001)
//   VIDEO_PATH      chemin du MPD (defaut /content/dash/stream.mpd)
//   ALGOS           liste separee par des virgules
//   SCENARIOS       liste separee par des virgules
//   REPEATS         repetitions par cellule (defaut 1)
//   MAX_MS          duree maximale d'une lecture (defaut 30000 ; ajustee
//                   automatiquement si un changement reseau est planifie plus tard)
//   BUFFER          objectif buffer du lecteur (defaut 30)
//   BENCH_BASELINE  =1 pour inclure dash.js si le vendor est present
//   CUTOFF_AT_MS    instant de la coupure des scenarios *_120 (defaut 120000 = 2 min)
//   CUTOFF_KBPS     debit impose apres coupure « cap » (defaut 300 = rendu 240p)
//   CUTOFF_LATENCY  latence imposee apres coupure (defaut 80 ms)
//   OBSERVE_AFTER_MS duree d'observation apres la coupure (defaut 60000)
// ============================================================================
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  launchBrowser, CdpClient, newPage, network, offline, sleep,
} from './cdp.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = process.env.BENCH_OUT ?? join(ROOT, 'results', 'raw');
const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
const VIDEO_PATH = process.env.VIDEO_PATH ?? '/content/dash/stream.mpd';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'admin';
const REPEATS = Math.max(1, Number(process.env.REPEATS ?? 1));
const MAX_MS = Math.max(1000, Number(process.env.MAX_MS ?? 30_000));
const BUFFER = Number(process.env.BUFFER ?? 30);
const ALGOS = (process.env.ALGOS ?? 'throughput,bba,bola,mpc')
  .split(',').map((s) => s.trim()).filter(Boolean);
const WANTED = process.env.SCENARIOS
  ? process.env.SCENARIOS.split(',').map((s) => s.trim()).filter(Boolean)
  : null;
const WITH_BASELINE = process.env.BENCH_BASELINE === '1';

// --- Parametres de la coupure programmee a 2 min ------------------------------
// 120000 ms = 2 minutes exactement. Le cap a 300 kbps correspond au rendu le
// plus bas de la ladder : l'ABR doit donc redescendre jusqu'a 240p pour rester
// lisible. `CUTOFF_KBPS` permet de changer le budget de donnees a appliquer.
const CUTOFF_AT_MS = Math.max(1000, Number(process.env.CUTOFF_AT_MS ?? 120_000));
const CUTOFF_KBPS = Math.max(1, Number(process.env.CUTOFF_KBPS ?? 300));
const CUTOFF_LATENCY = Math.max(0, Number(process.env.CUTOFF_LATENCY ?? 80));
// Apres la coupure, le lecteur consomme d'abord le buffer deja telecharge
// (~30 s avec BUFFER=30) avant de demander un nouveau segment. Il faut donc
// observer au moins une minute pour voir l'ABR redescendre en qualite.
const OBSERVE_AFTER_MS = Math.max(5000, Number(process.env.OBSERVE_AFTER_MS ?? 60_000));
/** Conditions appliquees apres la coupure : debit plafonne, pas coupure totale. */
const cappedConditions = () => network(CUTOFF_KBPS, CUTOFF_LATENCY);

// ----------------------------------------------------------------------------
// Profils reseau. `changes` = evenements planifies pendant la lecture :
// { atMs, conditions } ; ils permettent de tester les transitions (chute,
// oscillation, coupure) sans toucher au code du lecteur.
// ----------------------------------------------------------------------------
export const SCENARIOS = {
  stable_low: {
    label: 'Stable bas (600 kbps, 40 ms)',
    initial: network(600, 40),
  },
  stable_mid: {
    label: 'Stable moyen (2500 kbps, 40 ms)',
    initial: network(2500, 40),
  },
  stable_high: {
    label: 'Stable haut (12000 kbps, 20 ms)',
    initial: network(12000, 20),
  },
  drop: {
    label: 'Chute brutale 8000 → 400 kbps a 8 s',
    initial: network(8000, 30),
    changes: [{ atMs: 8000, conditions: network(400, 80) }],
  },
  oscillation: {
    label: 'Oscillations 4000 ↔ 350 kbps toutes les 5 s',
    initial: network(4000, 30),
    changes: [5000, 10000, 15000, 20000, 25000].flatMap((atMs, i) => [
      { atMs, conditions: network(i % 2 === 0 ? 350 : 4000, 50) },
    ]),
  },
  loss_1: {
    label: 'Perte de paquets 1 % (2500 kbps)',
    initial: network(2500, 40, 1000, 1),
  },
  loss_5: {
    label: 'Perte de paquets 5 % (2500 kbps)',
    initial: network(2500, 40, 1000, 5),
  },
  latency_200: {
    label: 'Latence 200 ms (2500 kbps)',
    initial: network(2500, 200),
  },
  dropout: {
    label: 'Coupure reseau 4 s a 10 s',
    initial: network(2500, 40),
    changes: [
      { atMs: 10_000, conditions: offline() },
      { atMs: 14_000, conditions: network(2500, 40) },
    ],
  },

  // --- Evaluation « budget de donnees » apres 2 min --------------------------
  // Deux variantes complementaires :
  //   cut_120      : la connexion n'est pas fermee, elle est PLAFONNEE au rendu
  //                  le plus bas. Le lecteur doit donc adapter sa qualite a la
  //                  quantite de donnee qui continue d'arriver (cas demandé).
  //   blackout_120 : la connexion est reellement BLOQUEE (offline) : on mesure
  //                  la consommation du buffer puis le rebuffering.
  cut_120: {
    label: `Plafonnement a 2 min : 12000 → ${CUTOFF_KBPS} kbps`,
    initial: network(12_000, 20),
    changes: [{ atMs: CUTOFF_AT_MS, conditions: cappedConditions() }],
    cut: { atMs: CUTOFF_AT_MS, kind: 'cap', kbps: CUTOFF_KBPS, latencyMs: CUTOFF_LATENCY },
  },
  blackout_120: {
    label: 'Blocage total de la connexion a 2 min (offline)',
    initial: network(12_000, 20),
    changes: [{ atMs: CUTOFF_AT_MS, conditions: offline() }],
    cut: { atMs: CUTOFF_AT_MS, kind: 'blackout', kbps: 0, latencyMs: 0 },
  },
};

/** Connexion admin : cookie HttpOnly renvoye dans Set-Cookie. */
async function adminCookie() {
  const res = await fetch(`${BASE_URL}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(`connexion admin impossible (HTTP ${res.status}) — verifier ADMIN_PASSWORD`);
  }
  const raw = res.headers.getSetCookie?.() ?? [];
  const cookie = raw.map((c) => c.split(';')[0]).find((c) => c.startsWith('abr_admin='));
  if (!cookie) throw new Error('cookie abr_admin absent de la reponse de login');
  return cookie;
}

/** Attend la fin de lecture ; applique les changements de conditions au fil du temps. */
async function waitForEnd(page, profile, maxMs) {
  const changes = [...(profile.changes ?? [])].sort((a, b) => a.atMs - b.atMs);
  const start = Date.now();
  let complete = false;
  let currentConditions = profile.initial;
  let nextChange = 0;

  while (Date.now() - start < maxMs) {
    const elapsed = Date.now() - start;
    while (nextChange < changes.length && elapsed >= changes[nextChange].atMs) {
      const change = changes[nextChange];
      currentConditions = change.conditions;
      await page.send('Network.emulateNetworkConditions', currentConditions);

      // Marqueur dans la télémétrie : l'horloge est celle du lecteur, donc
      // l'analyse avant/après coupure reste alignée sur les événements segment,
      // switch et rebuffer (et non sur l'horloge murale du banc CDP).
      const marker = {
        atMs: change.atMs,
        offline: change.conditions.offline === true,
        downloadKbps: Math.round((change.conditions.downloadThroughput ?? 0) * 8 / 1000),
        latencyMs: change.conditions.latency ?? 0,
      };
      try {
        await page.evaluate(
          `window.__abrTelemetry?.record('network_change', ${JSON.stringify(marker)}); 'marked'`,
        );
      } catch { /* lecteur non démarré ou API absente : marqueur facultatif */ }
      nextChange++;
    }
    // Le contexte JS peut etre temporairement indisponible juste apres la
    // navigation : on ignore les erreurs de evaluate et on retente.
    let title = null;
    try { title = await page.evaluate('document.title'); } catch { /* navigation */ }
    if (title === 'BENCH:DONE') {
      complete = true;
      break;
    }
    await sleep(500);
  }

  if (!complete) {
    // Cloture explicite : le bouton Arreter declenche telemetry.endSession(),
    // donc la session reste exploitable meme si la video n'est pas terminee.
    await page.evaluate("document.getElementById('btn-stop')?.click(); 'stopped'");
    await sleep(1200);
  }
  return { complete, elapsedMs: Date.now() - start };
}

/** Recupere la session terminee identifiee par runId. */
async function fetchSession(cookie, runId) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(`${BASE_URL}/api/v1/sessions?full=1`, {
      headers: { Cookie: cookie },
    });
    if (!res.ok) throw new Error(`liste des sessions impossible (HTTP ${res.status})`);
    const sessions = await res.json();
    const found = sessions.find((s) => s.run_id === runId && s.ended_at);
    if (found) {
      const detail = await fetch(`${BASE_URL}/api/v1/sessions/${found.id}`, {
        headers: { Cookie: cookie },
      });
      if (detail.ok) return { ...(await detail.json()), runId };
    }
    await sleep(500);
  }
  throw new Error(`session ${runId} introuvable ou non cloturee`);
}

/** Construit l'URL du lecteur pour une strategie donnee. */
function playerUrl(algo, runId, scenario) {
  const params = new URLSearchParams({
    video: VIDEO_PATH,
    algo,
    auto: '1',
    muted: '1',
    run: runId,
    scenario,
    buffer: String(BUFFER),
    base: BASE_URL,
    cmcd: '1',
  });
  return `${BASE_URL}/app/player.html?${params}`;
}

/** URL de la baseline dash.js (si le vendor a ete installe). */
function baselineUrl(runId, scenario) {
  const params = new URLSearchParams({
    video: VIDEO_PATH,
    auto: '1',
    run: runId,
    scenario,
    buffer: String(BUFFER),
    base: BASE_URL,
  });
  return `${BASE_URL}/app/bench/dashjs.html?${params}`;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const cookie = await adminCookie();
  const names = WANTED ?? Object.keys(SCENARIOS);
  const invalid = names.filter((n) => !SCENARIOS[n]);
  if (invalid.length) throw new Error(`scenarios inconnus : ${invalid.join(', ')}`);

  if (WITH_BASELINE) {
    const vendor = join(ROOT, 'client', 'public', 'bench', 'vendor', 'dash.all.min.js');
    if (!existsSync(vendor)) {
      console.warn('[bench] dash.js absent — baseline ignore (voir scripts/bench/README.md)');
    } else if (!ALGOS.includes('dashjs')) {
      ALGOS.push('dashjs');
    }
  }

  // Un scenario a coupure planifiee (2 min) est inutile si MAX_MS s'arrete a
  // 30 s : on prolonge automatiquement la lecture pour observer l'adaptation
  // apres consommation du buffer (60 s par defaut, cf. OBSERVE_AFTER_MS).
  const lastChangeMs = Math.max(0, ...names.flatMap((n) =>
    (SCENARIOS[n].changes ?? []).map((c) => c.atMs)));
  const effectiveMaxMs = Math.max(MAX_MS, lastChangeMs + OBSERVE_AFTER_MS);
  if (effectiveMaxMs > MAX_MS) {
    console.warn(`[bench] MAX_MS=${MAX_MS}ms trop court pour la coupure a ` +
      `${lastChangeMs}ms — prolongement automatique a ${effectiveMaxMs}ms`);
  }
  console.log(`[bench] ${names.length} scenario(s) x ${ALGOS.length} algo(s) x ${REPEATS} repetition(s)`);
  console.log(`[bench] base=${BASE_URL} video=${VIDEO_PATH} max=${effectiveMaxMs}ms buffer=${BUFFER}s`);

  // Une coupure a 2 min n'est observable que si LE MEDIA TESTE dure plus de
  // 2 min. On interroge le catalogue (/api/videos) avec VIDEO_PATH : verifier
  // ladder.json donnerait un faux avertissement quand on bench une autre video.
  if (lastChangeMs > 0) {
    try {
      const res = await fetch(`${BASE_URL}/api/videos`);
      if (res.ok) {
        const videos = await res.json();
        const chosen = videos.find((v) => v.mpdPath === VIDEO_PATH);
        const mediaSec = Number(chosen?.durationSec);
        if (Number.isFinite(mediaSec) && mediaSec * 1000 <= lastChangeMs) {
          console.warn(`[bench] ATTENTION : ${VIDEO_PATH} dure ${mediaSec}s et la coupure ` +
            `est a ${lastChangeMs / 1000}s — la video se termine avant la coupure. ` +
            'Regenerer avec CONTENT_DURATION_S=240 npm run content (voir README).');
        }
      }
    } catch { /* catalogue indisponible : on ignore l'avertissement */ }
  }

  const browser = await launchBrowser();
  const client = await new CdpClient(browser.wsUrl);
  client.listen();
  await client.open();

  const failures = [];
  try {
    for (const scenario of names) {
      const profile = SCENARIOS[scenario];
      for (const algo of ALGOS) {
        for (let rep = 1; rep <= REPEATS; rep++) {
          const runId = `${scenario}-${algo}-r${rep}-${Date.now().toString(36)}`;
          const url = algo === 'dashjs'
            ? baselineUrl(runId, scenario)
            : playerUrl(algo, runId, scenario);
          const page = await newPage(client);
          const t0 = Date.now();
          try {
            await page.send('Network.emulateNetworkConditions', profile.initial);
            await page.send('Page.navigate', { url });
            const result = await waitForEnd(page, profile, effectiveMaxMs);
            const session = await fetchSession(cookie, runId);
            const record = {
              runId,
              scenario,
              scenarioLabel: profile.label,
              algo,
              repeat: rep,
              video: VIDEO_PATH,
              baseUrl: BASE_URL,
              profile,
              /** Metadonnees de coupure pour l'analyse Excel avant/apres. */
              cut: profile.cut ?? null,
              result,
              durationMs: Date.now() - t0,
              summary: session.summary ?? null,
              sessionId: session.id,
              events: session.events ?? [],
            };
            writeFileSync(join(OUT_DIR, `${runId}.json`), JSON.stringify(record, null, 2));
            const qoe = record.summary?.qoe?.qoeLinear;
            console.log(
              `[bench] ${scenario.padEnd(12)} ${algo.padEnd(11)} r${rep}` +
              ` | ${result.complete ? 'fin' : 'tronque'} ${(result.elapsedMs / 1000).toFixed(1)}s` +
              ` | QoE ${qoe != null ? Number(qoe).toFixed(2) : '—'}` +
              ` | segments ${record.summary?.segmentsDownloaded ?? 0}`,
            );
          } catch (err) {
            failures.push({ runId, error: String(err?.message ?? err) });
            console.error(`[bench] ECHEC ${runId} : ${err?.message ?? err}`);
          } finally {
            await client.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
          }
        }
      }
    }
  } finally {
    client.close();
    browser.close();
  }

  writeFileSync(join(OUT_DIR, '_failures.json'), JSON.stringify(failures, null, 2));
  console.log(`[bench] termine — ${failures.length} echec(s). Resultats : ${OUT_DIR}`);
  if (failures.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[bench] erreur fatale :', err?.message ?? err);
  process.exitCode = 1;
});
