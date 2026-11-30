// ============================================================================
// Page administration — réservée à l'administrateur (cookie de session signé
// par le collecteur). CRUD complet sur les vidéos :
//   - Create : upload MP4 (XMLHttpRequest → barre de progression) puis
//     transcodage DASH côté serveur (FFmpeg), statut suivi par polling ;
//   - Read   : liste des vidéos (y compris en cours de traitement / en erreur) ;
//   - Update : renommage en ligne (titre) + masquage/affichage dans le
//     catalogue public (PATCH /api/admin/videos/:id) ;
//   - Delete : suppression des fichiers DASH + ligne SQL.
// ============================================================================
// Styles : Bootstrap + Bootstrap Icons (paquets npm) + compléments séparés.
import 'bootstrap/dist/css/bootstrap.min.css';
import 'bootstrap-icons/font/bootstrap-icons.css';
import '../styles/admin.css';
import { fetchWithRetry } from './net/retry.js';
import { registerServiceWorker } from './pwa.js';

/** Ligne vidéo côté administrateur (inclut les vidéos en cours de traitement). */
interface AdminVideo {
  id: string;
  title: string;
  status: 'ready' | 'processing' | 'error';
  /** Masquée au catalogue public (visible admin uniquement). */
  hidden: boolean;
  progress: number | null;
  error: string | null;
  mpdPath: string | null;
  posterPath: string | null;
  durationSec: number | null;
  renditions: { height: number; kbps: number }[] | null;
  sizeBytes: number | null;
  createdAt: number;
}

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDuration(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m} min ${String(s).padStart(2, '0')} s` : `${s} s`;
}

function fmtSize(bytes: number | null): string {
  if (bytes == null) return '—';
  return bytes > 1e9 ? `${(bytes / 1e9).toFixed(2)} Go` : `${(bytes / 1e6).toFixed(1)} Mo`;
}

// --- Vues ---------------------------------------------------------------------
function showLogin(): void {
  $('view-login').classList.remove('d-none');
  $('view-admin').classList.add('d-none');
}

function showAdmin(): void {
  $('view-login').classList.add('d-none');
  $('view-admin').classList.remove('d-none');
  void loadVideos();
  // Connexion demandée depuis une autre page (dashboard → 401 → ?next=…) :
  // on y retourne une fois authentifié.
  const next = new URLSearchParams(location.search).get('next');
  if (next && next.startsWith('/app/')) location.href = next;
}

// --- Connexion ------------------------------------------------------------------
$('form-login').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const errorBox = $('login-error');
  errorBox.classList.add('d-none');
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ($('admin-password') as HTMLInputElement).value }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      errorBox.textContent = body.error ?? 'Mot de passe incorrect.';
      errorBox.classList.remove('d-none');
      return;
    }
    showAdmin();
  } catch (e) {
    errorBox.textContent = `Collecteur injoignable : ${e instanceof Error ? e.message : String(e)}`;
    errorBox.classList.remove('d-none');
  }
});

$('btn-logout').addEventListener('click', async () => {
  try { await fetch('/api/admin/logout', { method: 'POST' }); } catch { /* déjà déconnecté */ }
  showLogin();
});

// --- Liste des vidéos (polling pendant les transcodages) --------------------------
let pollTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePoll(hasProcessing: boolean): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  if (hasProcessing) pollTimer = setTimeout(() => { void loadVideos(); }, 2000);
}

async function loadVideos(): Promise<void> {
  try {
    const res = await fetchWithRetry('/api/admin/videos');
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const videos = (await res.json()) as AdminVideo[];

    const tbody = $('videos-body');
    tbody.innerHTML = '';
    let processing = false;

    for (const v of videos) {
      tbody.appendChild(renderRow(v));
      if (v.status === 'processing') processing = true;
    }

    if (!videos.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-secondary">Aucune vidéo — ajoute un MP4 ci-dessus.</td></tr>';
    }
    $('admin-video-count').textContent = String(videos.length);
    schedulePoll(processing);
  } catch (e) {
    console.error('[admin] liste impossible :', e);
  }
}

/** Ligne du tableau : statut, progression, et actions (éditer / masquer / supprimer). */
function renderRow(v: AdminVideo): HTMLTableRowElement {
  const tr = document.createElement('tr');

  let statusBadge: string;
  if (v.status === 'ready') {
    statusBadge = '<span class="badge text-bg-success"><i class="bi bi-check-circle"></i> prête</span>';
  } else if (v.status === 'processing') {
    const pct = v.progress != null ? Math.round(v.progress * 100) : 0;
    statusBadge =
      `<span class="badge text-bg-warning"><i class="bi bi-arrow-repeat"></i> transcodage</span>` +
      `<div class="progress progress-thin mt-1"><div class="progress-bar" role="progressbar" style="width: ${pct}%"></div></div>`;
  } else {
    statusBadge =
      `<span class="badge text-bg-danger"><i class="bi bi-x-circle"></i> erreur</span>` +
      `<div class="small text-secondary text-wrap">${escapeHtml(v.error ?? '—')}</div>`;
  }

  const renditions = v.renditions?.length
    ? v.renditions.map((r) => `${r.height}p·${r.kbps}k`).join(' ')
    : '—';

  // Titre + badge « masquée » (visible admin, absente du catalogue public).
  const titleCell =
    `<div class="d-flex align-items-center gap-2 flex-wrap">
       <span class="text-wrap" data-title="${escapeHtml(v.id)}">${escapeHtml(v.title)}</span>
       ${v.hidden ? '<span class="badge text-bg-secondary" title="Invisible dans le catalogue public"><i class="bi bi-eye-slash"></i> masquée</span>' : ''}
     </div>`;

  // Actions : Modifier (CRUD Update) / Masquer-Afficher / Supprimer (Delete).
  const actions =
    `<div class="btn-group btn-group-sm" role="group" aria-label="Actions sur la vidéo">
       <button type="button" class="btn btn-outline-secondary d-inline-flex align-items-center gap-1"
               data-edit="${escapeHtml(v.id)}" title="Modifier le titre">
         <i class="bi bi-pencil"></i><span class="d-none d-md-inline">Modifier</span>
       </button>
       <button type="button" class="btn btn-outline-secondary d-inline-flex align-items-center gap-1"
               data-toggle-hidden="${escapeHtml(v.id)}" title="${v.hidden ? 'Afficher dans le catalogue public' : 'Masquer du catalogue public'}">
         <i class="bi ${v.hidden ? 'bi-eye' : 'bi-eye-slash'}"></i><span class="d-none d-md-inline">${v.hidden ? 'Afficher' : 'Masquer'}</span>
       </button>
       <button type="button" class="btn btn-outline-danger d-inline-flex align-items-center gap-1"
               data-delete="${escapeHtml(v.id)}">
         <i class="bi bi-trash"></i><span class="d-none d-md-inline">Supprimer</span>
       </button>
     </div>`;

  tr.innerHTML = `
    <td class="text-wrap">${titleCell}</td>
    <td class="text-nowrap">${statusBadge}</td>
    <td class="text-nowrap">${fmtDuration(v.durationSec)}</td>
    <td class="small text-nowrap">${escapeHtml(renditions)}</td>
    <td class="text-nowrap">${fmtSize(v.sizeBytes)}</td>
    <td class="text-nowrap small">${new Date(v.createdAt).toLocaleString('fr-FR')}</td>
    <td class="text-end">${actions}</td>`;

  tr.querySelector('[data-edit]')?.addEventListener('click', () => beginTitleEdit(tr, v));
  tr.querySelector('[data-toggle-hidden]')?.addEventListener('click', () => { void setHidden(v.id, !v.hidden); });
  tr.querySelector('[data-delete]')?.addEventListener('click', () => { void deleteVideo(v.id, v.title); });
  return tr;
}

// --- Update : renommage en ligne + masquage ---------------------------------------

/** Remplace le titre par un formulaire inline (Enregistrer / Annuler). */
function beginTitleEdit(tr: HTMLTableRowElement, v: AdminVideo): void {
  const cell = tr.cells[0];
  const original = v.title;
  cell.innerHTML = `
    <form class="d-flex gap-2 align-items-center flex-wrap" data-edit-form="${escapeHtml(v.id)}">
      <input type="text" class="form-control form-control-sm title-edit-input"
             value="${escapeHtml(original)}" maxlength="120" aria-label="Nouveau titre" />
      <button type="submit" class="btn btn-sm btn-primary d-inline-flex align-items-center gap-1">
        <i class="bi bi-check-lg"></i> Enregistrer
      </button>
      <button type="button" class="btn btn-sm btn-outline-secondary" data-cancel>Annuler</button>
    </form>`;
  const form = cell.querySelector('form') as HTMLFormElement;
  const input = form.querySelector('input') as HTMLInputElement;
  input.focus();
  input.select();
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const title = input.value.trim();
    if (title && title !== original) void renameVideo(v.id, title);
    else void loadVideos(); // inchangé → simple rafraîchissement
  });
  form.querySelector('[data-cancel]')?.addEventListener('click', () => { void loadVideos(); });
}

/** PATCH {title} : renomme la vidéo puis rafraîchit la liste. */
async function renameVideo(id: string, title: string): Promise<void> {
  try {
    const res = await patchVideo(id, { title });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    void loadVideos();
  } catch (e) {
    window.alert(`Renommage impossible : ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** PATCH {hidden} : masque / affiche la vidéo dans le catalogue public. */
async function setHidden(id: string, hidden: boolean): Promise<void> {
  try {
    const res = await patchVideo(id, { hidden });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    void loadVideos();
  } catch (e) {
    window.alert(`Modification impossible : ${e instanceof Error ? e.message : String(e)}`);
  }
}

function patchVideo(id: string, body: { title?: string; hidden?: boolean }): Promise<Response> {
  return fetch(`/api/admin/videos/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// --- Delete ------------------------------------------------------------------------

async function deleteVideo(id: string, title: string): Promise<void> {
  if (!window.confirm(`Supprimer « ${title} » ? Les fichiers DASH seront effacés du serveur.`)) return;
  try {
    const res = await fetch(`/api/admin/videos/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    void loadVideos();
  } catch (e) {
    window.alert(`Suppression impossible : ${e instanceof Error ? e.message : String(e)}`);
  }
}

// --- Create : upload MP4 avec progression (XMLHttpRequest) --------------------------

$('form-upload').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const file = ($('upload-file') as HTMLInputElement).files?.[0];
  const titleInput = ($('upload-title') as HTMLInputElement).value.trim();
  if (!file) return;

  // Titre AVANT fichier : multer expose alors req.body.title au moment de
  // nommer le fichier côté serveur (l'ID de vidéo en est dérivé).
  const form = new FormData();
  form.append('title', titleInput || file.name.replace(/\.[^.]+$/, ''));
  form.append('file', file);

  const xhr = new XMLHttpRequest();
  const barWrap = $('upload-progress-wrap');
  const bar = $('upload-progress');
  const status = $('upload-status');
  const btn = $('btn-upload') as HTMLButtonElement;

  btn.disabled = true;
  barWrap.classList.remove('d-none');
  status.textContent = `Envoi de « ${file.name} » (${fmtSize(file.size)}) vers le serveur…`;

  // Suivi de la progression de l'upload (pas disponible sur fetch).
  xhr.upload.addEventListener('progress', (e) => {
    if (e.lengthComputable) bar.style.width = `${Math.round((e.loaded / e.total) * 100)}%`;
  });

  xhr.addEventListener('load', () => {
    btn.disabled = false;
    if (xhr.status >= 200 && xhr.status < 300) {
      bar.style.width = '100%';
      status.textContent = 'Upload terminé — transcodage DASH en cours sur le serveur (FFmpeg)…';
      ($('upload-file') as HTMLInputElement).value = '';
      ($('upload-title') as HTMLInputElement).value = '';
      void loadVideos();
    } else {
      let message = `Erreur ${xhr.status}`;
      try { message = ((JSON.parse(xhr.responseText) as { error?: string }).error) ?? message; } catch { /* corps non JSON */ }
      status.textContent = `Échec de l'upload : ${message}`;
    }
  });

  xhr.addEventListener('error', () => {
    btn.disabled = false;
    status.textContent = 'Erreur réseau pendant l\'upload.';
  });

  xhr.open('POST', '/api/admin/videos');
  xhr.send(form);
});

// --- Initialisation : déjà connecté ? --------------------------------------------
(async (): Promise<void> => {
  registerServiceWorker(null);
  try {
    const res = await fetch('/api/admin/status');
    if (res.ok) {
      const info = (await res.json()) as { maxUploadMb: number; ffmpeg: boolean };
      $('upload-limit').textContent = info.ffmpeg
        ? `Jusqu'à ${info.maxUploadMb} Mo — transcodage DASH automatique (FFmpeg disponible).`
        : 'Attention : FFmpeg est introuvable côté serveur, le transcodage échouera.';
      showAdmin();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
})();
