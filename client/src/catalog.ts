// ============================================================================
// Page catalogue — liste les vidéos publiées par le collecteur
// (GET /api/videos) et propose un lien vers le lecteur pour chacune.
// Utilisateur anonyme : il peut seulement choisir une vidéo et la lire.
// ============================================================================
// Styles : Bootstrap + Bootstrap Icons (paquets npm) + compléments séparés.
import 'bootstrap/dist/css/bootstrap.min.css';
import 'bootstrap-icons/font/bootstrap-icons.css';
import '../styles/catalog.css';
import { fetchWithRetry } from './net/retry.js';
import { registerServiceWorker } from './pwa.js';

/** Entrée vidéo telle que servie par le collecteur (table `videos`). */
interface VideoEntry {
  id: string;
  title: string;
  status: 'ready' | 'processing' | 'error';
  mpdPath: string;
  posterPath: string | null;
  durationSec: number | null;
  /** Rendus [{height, kbps}] du plus bas au plus haut. */
  renditions: { height: number; kbps: number }[] | null;
}

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

/** Durée lisible : « 4 min 07 s ». */
function fmtDuration(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m} min ${String(s).padStart(2, '0')} s` : `${s} s`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Carte Bootstrap d'une vidéo (poster, titre, rendus, lien lecteur). */
function renderCard(v: VideoEntry): HTMLElement {
  const col = document.createElement('div');
  col.className = 'col';

  const heights = v.renditions?.length
    ? v.renditions.map((r) => `${r.height}p`).join(' · ')
    : 'multi-débits';
  const poster = v.posterPath
    ? `<img src="${escapeHtml(v.posterPath)}" class="card-img-top video-poster" alt="Aperçu de ${escapeHtml(v.title)}" loading="lazy" />`
    : `<div class="card-img-top video-poster video-poster-empty d-flex align-items-center justify-content-center">
         <i class="bi bi-film"></i>
       </div>`;

  col.innerHTML = `
    <div class="card h-100 video-card">
      ${poster}
      <div class="card-body d-flex flex-column gap-2">
        <h2 class="h6 card-title mb-0">${escapeHtml(v.title)}</h2>
        <div class="d-flex flex-wrap gap-1 small text-secondary">
          <span class="badge text-bg-secondary"><i class="bi bi-stopwatch"></i> ${fmtDuration(v.durationSec)}</span>
          <span class="badge text-bg-secondary">${escapeHtml(heights)}</span>
        </div>
        <a class="btn btn-primary btn-sm mt-auto d-flex align-items-center justify-content-center gap-1"
           href="/app/player.html?video=${encodeURIComponent(v.mpdPath)}&title=${encodeURIComponent(v.title)}">
          <i class="bi bi-play-fill"></i> Regarder
        </a>
      </div>
    </div>`;
  return col;
}

async function loadCatalog(): Promise<void> {
  const grid = $('video-grid');
  try {
    // Reprise automatique sur 502/503 (réveil Render) — cf. net/retry.ts.
    const res = await fetchWithRetry('/api/videos');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const videos = (await res.json()) as VideoEntry[];

    grid.innerHTML = '';
    for (const v of videos) grid.appendChild(renderCard(v));

    $('video-error').classList.add('d-none');
    $('video-empty').classList.toggle('d-none', videos.length > 0);
    $('video-count').textContent = `${videos.length} vidéo${videos.length > 1 ? 's' : ''}`;
  } catch (e) {
    console.error('[catalogue] chargement impossible :', e);
    $('video-error').classList.remove('d-none');
    $('video-count').textContent = 'indisponible';
  }
}

// Le bouton est dans le HTML (aucun CSS inline) : il permet de relancer
// manuellement après un réveil Render sans recharger toute la page.
$('video-retry').addEventListener('click', () => { void loadCatalog(); });

void loadCatalog();
registerServiceWorker(null);
