// ============================================================================
// Tableau de bord de télémétrie :
//   - liste des sessions (REST GET /api/v1/sessions)
//   - vue détaillée d'une session : débit joué/réseau, buffer, rebufferings
//   - flux temps réel SSE (GET /api/v1/stream) : met à jour la session ouverte
// ============================================================================
// Styles : Bootstrap + Bootstrap Icons (paquets npm) + compléments séparés.
import 'bootstrap/dist/css/bootstrap.min.css';
import 'bootstrap-icons/font/bootstrap-icons.css';
import '../../styles/dashboard.css';

import Chart from 'chart.js/auto';
import type { ChartPoint } from '../types.js';
import { fetchWithRetry } from '../net/retry.js';
import { registerServiceWorker } from '../pwa.js';

interface SessionRow {
  id: string;
  created_at: number;
  algo: string | null;
  scenario: string | null;
  run_id: string | null;
  video: string | null;
  ended_at: number | null;
  summary?: SessionSummary;
}

interface SessionSummary {
  startupMs?: number | null;
  rebufferCount?: number;
  rebufferTotalMs?: number;
  switchCount?: number;
  meanPlayedBitrateKbps?: number | null;
  meanThroughputKbps?: number | null;
  droppedFrames?: number | null;
  qoe?: { qoeLinear?: number; meanQuality?: number };
}

interface StoredEvent {
  ts: number;
  type: string;
  payload: Record<string, unknown>;
}

interface SessionDetail extends SessionRow {
  events: StoredEvent[];
}

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

let selectedSession: string | null = null;
let events: StoredEvent[] = [];
let bitrateChart: Chart | null = null;
let bufferChart: Chart | null = null;

/** Catalogue public : mpdPath → titre lisible (repli : nom de fichier). */
const videoTitles = new Map<string, string>();

async function loadVideoTitles(): Promise<void> {
  try {
    const res = await fetch('/api/videos');
    if (!res.ok) return;
    const videos = (await res.json()) as { mpdPath: string; title: string }[];
    for (const v of videos) videoTitles.set(v.mpdPath, v.title);
  } catch { /* catalogue indisponible : on affichera le chemin */ }
}

/** Libellé d'une vidéo jouée en session (titre du catalogue ou nom court). */
function videoLabel(video: string | null): string {
  if (!video) return '—';
  let path = video.split('?')[0];
  try {
    // La télémétrie stocke l'URL absolue du MPD ; le catalogue, le chemin
    // relatif → normalisation pour la recherche.
    path = new URL(path, location.origin).pathname;
  } catch { /* pas une URL valide : on garde le brut */ }
  return videoTitles.get(path) ?? path.split('/').slice(-2).join('/');
}

/** 401 → la page de connexion administrateur (analyse réservée à l'admin). */
function redirectIfUnauthorized(status: number): boolean {
  if (status === 401) {
    location.href = `/app/admin.html?next=${encodeURIComponent(location.pathname)}`;
    return true;
  }
  return false;
}

// --- Chargement de la liste ----------------------------------------------------
async function loadSessions(): Promise<void> {
  try {
    const res = await fetchWithRetry('/api/v1/sessions?full=1');
    if (!res.ok && res.status !== 401) throw new Error(`HTTP ${res.status}`);
    if (redirectIfUnauthorized(res.status)) return;
    const sessions = (await res.json()) as SessionRow[];
    const tbody = document.querySelector('#sessions-table tbody') as HTMLElement;
    tbody.innerHTML = '';
    for (const s of sessions.slice(0, 50)) {
      const tr = document.createElement('tr');
      if (s.id === selectedSession) tr.className = 'selected';
      tr.innerHTML = `
        <td class="mono">${new Date(s.created_at).toLocaleTimeString('fr-FR')}</td>
        <td>${s.algo ?? '—'}</td>
        <td class="text-nowrap">${escape(videoLabel(s.video))}</td>
        <td>${s.scenario ?? (s.ended_at ? '' : '<i class="bi bi-record-fill text-danger"></i>')}</td>
        <td class="mono">${s.summary?.qoe?.qoeLinear?.toFixed(2) ?? '—'}</td>`;
      tr.addEventListener('click', () => { void selectSession(s.id); });
      tbody.appendChild(tr);
    }
  } catch (e) {
    // Le polling continue : une panne transitoire (réveil Render) ne doit pas
    // provoquer de rejection non traitée ni vider le tableau existant.
    console.error('[dashboard] liste des sessions impossible :', e);
  }
}

function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// --- Sélection d'une session ---------------------------------------------------
async function selectSession(id: string): Promise<void> {
  selectedSession = id;
  const res = await fetch(`/api/v1/sessions/${id}`);
  const detail = (await res.json()) as SessionDetail;
  events = detail.events;
  renderSession(detail);
  void loadSessions();
}

function segmentPoints(filter: (p: Record<string, unknown>) => boolean, key: string): ChartPoint[] {
  return events
    .filter((e) => e.type === 'segment' && filter(e.payload))
    .map((e) => ({ t: Number(e.payload.t ?? 0) / 1000, value: Number(e.payload[key] ?? 0) }));
}

function renderSession(detail: SessionDetail): void {
  const s = detail.summary ?? {};
  const qoe = s.qoe ?? {};
  const metrics = $('session-metrics');
  const rows: [string, string][] = [
    ['Démarrage', s.startupMs != null ? `${(s.startupMs / 1000).toFixed(2)} s` : '—'],
    ['Rebufferings', `${s.rebufferCount ?? 0} (${((s.rebufferTotalMs ?? 0) / 1000).toFixed(1)}s)`],
    ['Switches', String(s.switchCount ?? 0)],
    ['Débit moyen joué', s.meanPlayedBitrateKbps != null ? `${s.meanPlayedBitrateKbps} kbps` : '—'],
    ['Débit réseau moyen', s.meanThroughputKbps != null ? `${s.meanThroughputKbps} kbps` : '—'],
    ['Frames perdues', String(s.droppedFrames ?? '—')],
    ['QoE linéaire', qoe.qoeLinear != null ? `${qoe.qoeLinear}/5` : '—'],
    ['Qualité moyenne', qoe.meanQuality != null ? `${qoe.meanQuality}` : '—'],
  ];
  metrics.innerHTML = rows
    .map(([k, v]) => `<div class="col-6 col-md-4"><div class="metric-k">${k}</div><div class="metric-v">${v}</div></div>`)
    .join('');
  $('qoe-main').textContent = qoe.qoeLinear != null ? `${qoe.qoeLinear} / 5` : '—';

  // --- Graphiques ---
  const played = segmentPoints((p) => p.track === 'video', 'bitrateKbps');
  const throughput = segmentPoints((p) => p.track === 'video', 'throughputKbps');
  const buffer = events
    .filter((e) => e.type === 'buffer')
    .map((e) => ({ t: Number(e.payload.t ?? 0) / 1000, value: Number(e.payload.level ?? 0) }));
  const rebuffers = events
    .filter((e) => e.type === 'rebuffer')
    .map((e) => ({ t: Number(e.payload.t ?? 0) / 1000, value: 0 }));
  const xy = (pts: ChartPoint[]) => pts.map((p) => ({ x: p.t, y: p.value }));

  if (!bitrateChart) {
    bitrateChart = new Chart(($('chart-bitrate') as HTMLCanvasElement).getContext('2d')!, {
      type: 'line',
      data: {
        datasets: [
          { label: 'débit joué (kbps)', data: xy(played), stepped: true, borderColor: '#38bdf8', borderWidth: 2, pointRadius: 0 },
          { label: 'débit réseau (kbps)', data: xy(throughput), borderColor: '#fbbf24', borderWidth: 1.5, pointRadius: 0 },
        ],
      },
      options: { animation: false, scales: { x: { type: 'linear', title: { display: true, text: 'temps (s)' } } } },
    });
    bufferChart = new Chart(($('chart-buffer') as HTMLCanvasElement).getContext('2d')!, {
      type: 'line',
      data: {
        datasets: [
          { label: 'buffer (s)', data: xy(buffer), borderColor: '#4ade80', backgroundColor: 'rgba(74,222,128,.12)', fill: true, borderWidth: 2, pointRadius: 0 },
          { label: 'rebuffering', data: xy(rebuffers), showLine: false, pointRadius: 5, pointStyle: 'crossRot', borderColor: '#f87171' },
        ],
      },
      options: { animation: false, scales: { x: { type: 'linear', title: { display: true, text: 'temps (s)' } }, y: { beginAtZero: true } } },
    });
  } else {
    (bitrateChart.data.datasets[0].data as unknown[]) = xy(played);
    (bitrateChart.data.datasets[1].data as unknown[]) = xy(throughput);
    bitrateChart.update('none');
    (bufferChart!.data.datasets[0].data as unknown[]) = xy(buffer);
    (bufferChart!.data.datasets[1].data as unknown[]) = xy(rebuffers);
    bufferChart!.update('none');
  }
}

// --- SSE temps réel --------------------------------------------------------------
function connectSse(): void {
  const es = new EventSource('/api/v1/stream');
  const status = $('sse-status');
  es.onopen = () => { status.textContent = 'SSE : connecté'; };
  es.onerror = () => { status.textContent = 'SSE : déconnecté (reconnexion…)'; };
  es.onmessage = (msg) => {
    try {
      const data = JSON.parse(msg.data) as { kind: string; sessionId: string; event?: StoredEvent };
      if (data.kind === 'event' && data.sessionId === selectedSession && data.event) {
        events.push(data.event);
        // Ré-affiche la session sélectionnée avec le nouvel événement
        const res = fetch(`/api/v1/sessions/${selectedSession}`).then((r) => r.json()).then((d: SessionDetail) => {
          events = d.events;
          renderSession(d);
        });
        void res;
      } else if (data.kind === 'session' || data.kind === 'session_end') {
        void loadSessions();
      }
      // Journal visuel des événements
      const el = $('events');
      const line = document.createElement('div');
      line.textContent = `${new Date().toLocaleTimeString('fr-FR')} [${data.sessionId.slice(0, 8)}] ${data.kind}`;
      el.prepend(line);
      while (el.childElementCount > 100) el.removeChild(el.lastChild as ChildNode);
    } catch { /* message SSE non JSON : ignoré */ }
  };
}

// --- Initialisation ---------------------------------------------------------------
registerServiceWorker(null);
void loadVideoTitles().then(() => loadSessions());
connectSse();
setInterval(() => { void loadSessions(); }, 5000);
