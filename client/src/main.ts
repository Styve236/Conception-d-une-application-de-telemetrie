// ============================================================================
// Page lecteur — câble l'UI au moteur de streaming.
// Le public ne voit que la vidéo et les contrôles de lecture ; les mesures,
// graphiques, sélecteurs de test et le journal sont réservés à l'admin
// authentifié (session vérifiée auprès du collecteur). La télémétrie continue
// d'être collectée pour tout le monde et le banc d'essai (?auto=1) reste actif.
// ============================================================================
// Styles : Bootstrap + Bootstrap Icons (paquets npm) + compléments séparés.
import 'bootstrap/dist/css/bootstrap.min.css';
import 'bootstrap-icons/font/bootstrap-icons.css';
import '../styles/main.css';

import { readEnv, resolveUrl } from './env.js';
import { createStrategy, strategyNames } from './abr/registry.js';
import { AbrManager } from './abr/manager.js';
import { StreamingEngine, type ChartPoint } from './player/engine.js';
import { TelemetryClient } from './telemetry/beacon.js';
import { createBitrateChart, createBufferChart, flatLine } from './charts.js';
import { registerServiceWorker } from './pwa.js';

const env = readEnv();
const video = document.getElementById('video') as HTMLVideoElement;

// --- Éléments UI -------------------------------------------------------------
const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const logEl = $('log');
const sessionPill = $('session-id');
const algoPill = $('pill-algo');
const basePill = $('pill-base');

// --- Mode administrateur ------------------------------------------------------
// Le HTML masque déjà les éléments `.admin-only` par défaut. On confirme la
// session admin via le cookie HttpOnly (jamais lisible en JS) : le collecteur
// répond 200 si elle est valide, 401 sinon. Aucune mesure n'est donc affichée
// sans authentification. La requête est lancée tôt pour que le dévoilement des
// panneaux soit prêt avant le démarrage des statistiques.
let adminMode = false;
const adminReady = (async (): Promise<boolean> => {
  try {
    const res = await fetch('/api/admin/status', {
      credentials: 'include',
      cache: 'no-store',
    });
    adminMode = res.ok;
  } catch {
    adminMode = false;
  }
  document.body.classList.toggle('is-admin', adminMode);
  return adminMode;
})();

// --- Journal d'événements (UI) ------------------------------------------------
function uiLog(message: string, level: 'info' | 'warn' | 'err' = 'info'): void {
  const line = document.createElement('div');
  line.className = `line ${level}`;
  const time = new Date().toLocaleTimeString('fr-FR');
  line.innerHTML = `<span class="t">${time}</span> <span class="${level}">${message.replace(/</g, '&lt;')}</span>`;
  logEl.prepend(line);
  while (logEl.childElementCount > 200) logEl.removeChild(logEl.lastChild as ChildNode);
}

// --- Sélecteurs ---------------------------------------------------------------
const selectAlgo = $('select-algo') as HTMLSelectElement;
for (const { name, label } of strategyNames()) {
  const opt = document.createElement('option');
  opt.value = name;
  opt.textContent = label;
  selectAlgo.appendChild(opt);
}
selectAlgo.value = env.algo in Object.fromEntries(strategyNames().map((s) => [s.name, s.label])) ? env.algo : 'throughput';

// --- Sélecteur de serveur / protocole ----------------------------------------
// En dev local : les deux piles nginx (:8080 = h1, :8443 = h2/h3).
// En production (page servie par nginx) : l'origine courante — le protocole
// dépend du schéma de la page (http = h1, https = h2 puis h3 via Alt-Svc).
const selectBase = $('select-base') as HTMLSelectElement;
const isLocalDev = ['localhost', '127.0.0.1'].includes(location.hostname);
const baseChoices: { value: string; label: string }[] = isLocalDev
  ? [
    { value: 'http://localhost:8080', label: 'HTTP/1.1 — :8080' },
    { value: 'https://localhost:8443', label: 'HTTP/2 + HTTP/3 — :8443 (TLS 1.3)' },
  ]
  : [
    {
      value: location.origin,
      label: `${location.protocol === 'https:' ? 'HTTPS (h2 puis h3)' : 'HTTP/1.1'} — ${location.host}`,
    },
  ];
// Le banc d'essai peut imposer une origine (?base=…), par exemple le service
// mono-service :3001 quand nginx n'est pas demarre. Ce choix est ajoute en tete
// de liste pour rester selectionnable (sinon le select retomberait sur :8080).
const baseParam = new URLSearchParams(location.search).get('base');
if (baseParam && !baseChoices.some((c) => c.value === baseParam)) {
  baseChoices.unshift({ value: baseParam, label: `Origine imposee — ${baseParam}` });
}
for (const { value, label } of baseChoices) {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = label;
  selectBase.appendChild(opt);
}
selectBase.value = baseChoices.some((c) => c.value === env.baseUrl)
  ? env.baseUrl
  : baseChoices[0].value;

const selectBuffer = $('select-buffer') as HTMLSelectElement;
// Le banc peut imposer un objectif de buffer arbitraire (ex. 10 s pour voir
// plus vite l'adaptation apres une coupure). Ajoutez l'option si elle n'existe
// pas, sinon `select.value = '10'` resterait vide et Number('') vaudrait 0.
const bufferParam = new URLSearchParams(location.search).get('buffer');
if (bufferParam && !Array.from(selectBuffer.options).some((o) => o.value === bufferParam)) {
  const opt = document.createElement('option');
  opt.value = bufferParam;
  opt.textContent = `${bufferParam} s (impose)`;
  selectBuffer.appendChild(opt);
}
selectBuffer.value = String(env.targetBuffer);
$('stat-buf-target').textContent = String(env.targetBuffer);

// Libellé court de la base courante dans la barre de navigation.
function baseLabel(url: string): string {
  const u = new URL(url);
  return `${u.protocol.replace(':', '')}${u.port ? `:${u.port}` : ''}`;
}

let currentBase = selectBase.value;
basePill.textContent = baseLabel(currentBase);
selectBase.addEventListener('change', () => {
  currentBase = selectBase.value;
  basePill.textContent = baseLabel(currentBase);
});

// Titre de la vidéo (passé par le catalogue, repli sur le nom du MPD).
const videoTitlePill = $('video-title');
videoTitlePill.textContent = `vidéo : ${env.title || env.mpdPath.split('/').slice(-2).join('/')}`;

// --- État global de session ---------------------------------------------------
let engine: StreamingEngine | null = null;
let telemetry: TelemetryClient | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;
let bitrateChart: ReturnType<typeof createBitrateChart> | null = null;
let bufferChart: ReturnType<typeof createBufferChart> | null = null;

const btnPlay = $('btn-play') as HTMLButtonElement;
const btnStop = $('btn-stop') as HTMLButtonElement;

async function startPlayback(): Promise<void> {
  if (engine) return;
  const algoName = selectAlgo.value;
  const mpdUrl = resolveUrl(currentBase, env.mpdPath);
  const targetBuffer = Number(selectBuffer.value);

  btnPlay.disabled = true;
  uiLog(`Démarrage — algorithme ${algoName}, source ${mpdUrl}`);

  try {
    // 1. Créer la session de télémétrie (session dédiée par lecture)
    telemetry = await TelemetryClient.create({
      algo: algoName,
      scenario: env.scenario || undefined,
      runId: env.runId || undefined,
      video: mpdUrl,
      baseUrl: currentBase,
    });
    // Point d'accès réservé au banc d'essai : il injecte un marqueur
    // « network_change » au moment exact où CDP modifie les conditions réseau.
    // Le marqueur utilise l'horloge de la télémétrie, donc l'analyse avant/après
    // coupure est alignée sur les événements du lecteur (pas sur l'horloge CDP).
    // Aucune donnée n'est lue ni affichée pour un utilisateur normal.
    (window as unknown as { __abrTelemetry?: TelemetryClient }).__abrTelemetry = telemetry;

    sessionPill.textContent = telemetry.id ? telemetry.id.slice(0, 8) : 'local';
    algoPill.textContent = algoName;
    basePill.textContent = baseLabel(currentBase);
    ($('link-mpd') as HTMLAnchorElement).href = mpdUrl;

    // 2. Démarrer le moteur (MPD → MSE → boucle ABR)
    engine = new StreamingEngine({
      video,
      mpdUrl,
      strategyName: algoName,
      targetBufferSeconds: targetBuffer,
      telemetry,
      abr: new AbrManager(createStrategy(algoName)),
      cmcd: env.cmcd,
      log: uiLog,
    });
    await engine.start();

    // 3. Lancer la lecture (autoplay : couper le son si demandé)
    if (env.muted) video.muted = true;
    try {
      await video.play();
      uiLog('Lecture démarrée');
    } catch (e) {
      uiLog(`Autoplay refusé (${e instanceof Error ? e.message : e}) — clique ▶ sur la vidéo`, 'warn');
    }

    // 4. Rafraîchissement périodique des statistiques (admin uniquement)
    if (await adminReady) startStatsLoop();
  } catch (e) {
    uiLog(`Échec du démarrage : ${e instanceof Error ? e.message : String(e)}`, 'err');
    btnPlay.disabled = false;
  }
}

async function stopPlayback(): Promise<void> {
  if (!engine) return;
  const finalStats = engine.getStats();
  engine.stop();
  engine = null;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
  if (telemetry) {
    await telemetry.endSession({
      qoe: finalStats.qoe,
      playback: {
        startupMs: finalStats.startupMs,
        rebufferCount: finalStats.rebufferCount,
        rebufferTotalMs: finalStats.rebufferTotalMs,
        droppedFrames: finalStats.droppedFrames,
      },
      algo: selectAlgo.value,
    });
    uiLog(`Session clôturée — QoE ${finalStats.qoe.qoeLinear}/5 (${finalStats.segmentsDownloaded} segments)`);
  }
  telemetry = null;
  video.pause();
  btnPlay.disabled = false;
}

function startStatsLoop(): void {
  statsTimer = setInterval(() => {
    if (!engine) return;
    const s = engine.getStats();

    $('stat-thr').textContent = s.throughputKbps > 0 ? `${s.throughputKbps}` : '—';
    $('stat-br').textContent = `${s.currentBitrateKbps}`;
    $('stat-br-s').textContent = s.currentResolution;
    $('stat-buf').textContent = s.bufferLevelSeconds.toFixed(1);
    ($('bar-buf') as HTMLElement).style.width = `${Math.min(100, (s.bufferLevelSeconds / Number(selectBuffer.value)) * 100)}%`;
    $('stat-start').textContent = s.startupMs !== null ? `${(s.startupMs / 1000).toFixed(2)}s` : '…';
    $('stat-rebuf').textContent = `${s.rebufferCount}`;
    $('stat-rebuf-s').textContent = `${(s.rebufferTotalMs / 1000).toFixed(1)}s cumulés`;
    $('stat-sw').textContent = `${s.switchCount}`;
    $('stat-sw-s').textContent = `${s.segmentsDownloaded} segments`;
    $('stat-drop').textContent = `${s.droppedFrames}`;
    $('stat-drop-s').textContent = `${s.totalFrames} décodées`;
    const qoe = s.qoe;
    $('stat-qoe').textContent = qoe.segmentsPlayed ? qoe.qoeLinear.toFixed(2) : '—';
    $('stat-qoe-s').textContent = `q̄ ${qoe.meanQuality.toFixed(2)} − sw ${qoe.switchPenalty.toFixed(2)} − rb ${qoe.rebufferPenalty.toFixed(2)}`;

    // Graphiques
    if (!bitrateChart || !bufferChart) {
      bitrateChart = createBitrateChart($('chart-bitrate') as HTMLCanvasElement, s.ladderKbps);
      bufferChart = createBufferChart($('chart-buffer') as HTMLCanvasElement, Number(selectBuffer.value));
    }
    bitrateChart.push(s.playedPoints, s.throughputPoints);
    const lastT = s.bufferPoints.length ? s.bufferPoints[s.bufferPoints.length - 1].t : 0;
    bufferChart.push(s.bufferPoints, flatLine(0, Math.max(lastT, 10), Number(selectBuffer.value)));
    bufferChart.pushRebuffers(s.rebufferEvents.map((r) => ({ t: r.t, value: 0 })));
  }, 500);
}

// --- Événements UI ------------------------------------------------------------
btnPlay.addEventListener('click', () => { void startPlayback(); });
btnStop.addEventListener('click', () => { void stopPlayback(); });
selectAlgo.addEventListener('change', () => { algoPill.textContent = selectAlgo.value; });

// Clôture propre si l'utilisateur quitte la page en cours de lecture
window.addEventListener('beforeunload', () => {
  engine?.stop();
  void telemetry?.flush();
});

// Lecture automatique (banc d'essai : ?auto=1)
if (env.auto) {
  uiLog('Mode automatique (banc d\'essai) — démarrage…');
  void startPlayback();
  // Signale la fin de lecture au harnais de test (polling du titre)
  video.addEventListener('ended', () => { document.title = 'BENCH:DONE'; });
}

registerServiceWorker($('pwa-status'));
