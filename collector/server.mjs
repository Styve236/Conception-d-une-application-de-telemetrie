// ============================================================================
// Collecteur de télémétrie QoE + gestion des vidéos — Express + SSE + SQLite
// ----------------------------------------------------------------------------
// Endpoints publics (lecteurs) :
//   POST /api/v1/sessions                → crée une session (métadonnées de run)
//   POST /api/v1/sessions/:id/events     → lot d'événements (sendBeacon / fetch keepalive)
//   POST /api/v1/sessions/:id/end        → clôture + résumé final
//   GET  /api/health                     → état du service (diagnostic déploiement)
//   GET  /api/videos                     → catalogue public (vidéos prêtes)
//
// Endpoints réservés à l'ADMINISTRateur (cookie de session) :
//   POST /api/admin/login | logout       → authentification (mot de passe ADMIN_PASSWORD)
//   GET  /api/admin/status               → 200 si connecté, 401 sinon
//   POST /api/admin/videos              → upload MP4 (multipart) → transcodage DASH
//   GET  /api/admin/videos              → toutes les vidéos (+ en cours)
//   DEL  /api/admin/videos/:id          → suppression (fichiers + ligne SQL)
//   GET  /api/v1/sessions*              → liste / détail / CSV (analyse QoE)
//   GET  /api/v1/export/summary.csv     → export CSV agrégé
//   GET  /api/v1/stream                 → SSE temps réel (tableau de bord)
// ============================================================================
import express from 'express';
import multer from 'multer';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import {
  mkdirSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync, cpSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transcodeToDash, ffmpegAvailable } from './transcode.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3001);
const DATA_DIR = process.env.DATA_DIR ?? join(ROOT, 'data');
const CONTENT_DIR = process.env.CONTENT_DIR ?? join(ROOT, '..', 'content');
const UPLOADS_DIR = join(CONTENT_DIR, 'uploads');
const VIDEOS_DIR = join(CONTENT_DIR, 'videos');
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(UPLOADS_DIR, { recursive: true });
mkdirSync(VIDEOS_DIR, { recursive: true });

// Déploiement mono-service (Render) avec disque persistant : au premier
// démarrage, le disque est vide → on y copie la démo embarquée dans l'image
// (cf. Dockerfile : le contenu est généré à la construction, pas au boot).
const BAKED_DEMO = join(ROOT, '..', 'content', 'dash');
if (CONTENT_DIR !== join(ROOT, '..', 'content')
    && !existsSync(join(CONTENT_DIR, 'dash', 'stream.mpd'))
    && existsSync(join(BAKED_DEMO, 'stream.mpd'))) {
  mkdirSync(join(CONTENT_DIR, 'dash'), { recursive: true });
  cpSync(BAKED_DEMO, join(CONTENT_DIR, 'dash'), { recursive: true });
  console.log('[collector] démo copiée de l\'image vers le disque persistant');
}

// --- Mot de passe administrateur (à définir via .env en production) -----------
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'admin';
if (!process.env.ADMIN_PASSWORD) {
  console.warn('[collector] AVERTISSEMENT : ADMIN_PASSWORD non définie → mot de passe par défaut « admin ». Définis-la dans .env pour le déploiement.');
}
/** Comparaison en temps constant (digest SHA-256 → longueurs égales). */
function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a), 'utf8').digest();
  const hb = createHash('sha256').update(String(b), 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

// --- Base SQLite (fichier persistant collector/data/telemetry.db) -----------
const db = new DatabaseSync(join(DATA_DIR, 'telemetry.db'));
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    created_at  REAL NOT NULL,
    ended_at    REAL,
    algo        TEXT,
    scenario    TEXT,
    run_id      TEXT,
    video       TEXT,
    base_url    TEXT,
    user_agent  TEXT,
    href        TEXT,
    summary     TEXT
  );
  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    ts         REAL NOT NULL,
    type       TEXT NOT NULL,
    payload    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, id);
  -- Catalogue vidéo : une ligne par vidéo envoyée par l'administrateur.
  -- status : processing (transcodage FFmpeg en cours) → ready | error.
  CREATE TABLE IF NOT EXISTS videos (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'processing',
    progress     REAL,
    error        TEXT,
    mpd_path     TEXT,
    poster_path  TEXT,
    duration_sec REAL,
    renditions   TEXT,
    size_bytes   INTEGER,
    upload_path  TEXT,
    original_name TEXT,
    created_at   REAL NOT NULL,
    updated_at   REAL NOT NULL
  );
`);

// Migration : colonne hidden (masquage public) pour les bases existantes.
try {
  db.exec('ALTER TABLE videos ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');
} catch {
  // « duplicate column name » → la base est déjà à jour.
}

// --- Taille maximale d'upload (Mo) -------------------------------------------
// 2 Go par défaut (banc local derrière nginx). Sur Render, le proxy d'edge
// limite les corps de requête (~100 Mo) → MAX_UPLOAD_MB=95 dans render.yaml.
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 2048);
if (!(MAX_UPLOAD_MB > 0)) throw new Error('MAX_UPLOAD_MB invalide');

// --- SSE : clients du tableau de bord ----------------------------------------
const sseClients = new Set();
function broadcast(message) {
  const line = `data: ${JSON.stringify(message)}\n\n`;
  for (const res of sseClients) {
    try { res.write(line); } catch { sseClients.delete(res); }
  }
}

// --- Résumé de session, recalculé côté serveur (source de vérité du banc) ----
function computeSummary(sessionId) {
  const events = db.prepare(
    'SELECT type, payload FROM events WHERE session_id = ? ORDER BY id'
  ).all(sessionId).map((r) => ({ type: r.type, ...JSON.parse(r.payload) }));

  const segments = events.filter((e) => e.type === 'segment' && e.track === 'video');
  const startup = events.find((e) => e.type === 'startup');
  const rebuffers = events.filter((e) => e.type === 'rebuffer' && typeof e.durationMs === 'number');
  const switches = events.filter((e) => e.type === 'switch');
  const qoe = [...events].reverse().find((e) => e.type === 'qoe');
  const lastBuffer = [...events].reverse().find((e) => e.type === 'buffer');

  // Débit moyen réellement joué (pondéré par la durée des segments téléchargés).
  let playedBits = 0, playedSeconds = 0;
  for (const s of segments) {
    const dur = (s.segmentDuration ?? 0) / 1000;
    if (s.track === 'video' && dur > 0) { playedBits += s.bitrateKbps * 1000 * dur; playedSeconds += dur; }
  }
  const throughputs = segments.map((s) => s.throughputKbps).filter((v) => typeof v === 'number');

  return {
    sessionEnded: !!db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(sessionId)?.ended_at,
    segmentsDownloaded: segments.length,
    startupMs: startup?.delayMs ?? null,
    rebufferCount: rebuffers.length,
    rebufferTotalMs: rebuffers.reduce((a, e) => a + e.durationMs, 0),
    switchCount: switches.length,
    meanPlayedBitrateKbps: playedSeconds > 0 ? Math.round(playedBits / playedSeconds / 1000) : null,
    maxPlayedBitrateKbps: segments.length ? Math.max(...segments.map((s) => s.bitrateKbps ?? 0)) : null,
    meanThroughputKbps: throughputs.length
      ? Math.round(throughputs.reduce((a, b) => a + b, 0) / throughputs.length) : null,
    droppedFrames: lastBuffer?.dropped ?? null,
    totalFrames: lastBuffer?.decoded ?? null,
    ...(qoe ? { qoe: qoe.payload ?? qoe } : {}),
  };
}

const app = express();
// Derrière un proxy inverse (nginx local, edge Render) : req.ip doit refléter
// X-Forwarded-For (anti force-brute) et req.secure X-Forwarded-Proto (cookie
// Secure en HTTPS).
app.set('trust proxy', true);
// Les beacons arrivent en text/plain (contournement CORS du sendBeacon,
// cf. JOURNAL.md) : on parse en JSON ces corps-là, mais PAS le multipart
// des uploads (géré par multer juste après).
app.use(express.json({
  type: (req) => {
    const ct = req.headers['content-type'] ?? '';
    return ct.startsWith('application/json') || ct.startsWith('text/plain');
  },
  limit: '5mb',
}));

// CORS : accès direct en dev (hors proxy nginx)
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Timing-Allow-Origin': '*',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ============================================================================
// Authentification administrateur (cookie de session en mémoire, TTL 12 h)
// ============================================================================
const ADMIN_TTL_MS = 12 * 3600 * 1000;
/** token → date d'expiration. */
const adminTokens = new Map();
/** ip → { failures, blockedUntil } — ralentit les attaques par force brute. */
const loginAttempts = new Map();

function cookieToken(req) {
  const raw = req.headers.cookie ?? '';
  const m = /(?:^|;\s*)abr_admin=([a-f0-9]+)/.exec(raw);
  return m ? m[1] : null;
}

function isHttps(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

/** Middleware : bloque la requête si l'admin n'est pas connecté. */
function requireAdmin(req, res, next) {
  const token = cookieToken(req);
  const expiry = token ? adminTokens.get(token) : undefined;
  if (expiry && expiry > Date.now()) {
    return next();
  }
  if (token) adminTokens.delete(token); // expiré
  res.status(401).json({ error: 'authentification administrateur requise' });
}

app.post('/api/admin/login', (req, res) => {
  const ip = req.ip ?? 'local';
  const attempt = loginAttempts.get(ip);
  if (attempt?.blockedUntil > Date.now()) {
    return res.status(429).json({ error: 'trop de tentatives — patiente un instant' });
  }
  const password = String(req.body?.password ?? '');
  if (!password || !safeEqual(password, ADMIN_PASSWORD)) {
    const next = { failures: (attempt?.failures ?? 0) + 1, blockedUntil: 0 };
    // 5 échecs → 10 s de blocage (protection basique contre la force brute).
    if (next.failures >= 5) {
      next.blockedUntil = Date.now() + 10_000;
      next.failures = 0;
    }
    loginAttempts.set(ip, next);
    return res.status(401).json({ error: 'mot de passe incorrect' });
  }
  loginAttempts.delete(ip);
  const token = randomBytes(24).toString('hex');
  adminTokens.set(token, Date.now() + ADMIN_TTL_MS);
  // Cookie HttpOnly (JS client ne peut pas le lire), SameSite=Lax (CSRF),
  // Secure si la requête arrive en HTTPS (nginx l'indique via X-Forwarded-Proto).
  res.cookie('abr_admin', token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: ADMIN_TTL_MS,
    secure: isHttps(req),
  });
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  const token = cookieToken(req);
  if (token) adminTokens.delete(token);
  res.clearCookie('abr_admin');
  res.json({ ok: true });
});

app.get('/api/admin/status', requireAdmin, (_req, res) => {
  res.json({ ok: true, ffmpeg: ffmpegAvailable(), maxUploadMb: MAX_UPLOAD_MB });
});

// ============================================================================
// Catalogue vidéo
// ============================================================================
/** Entrée du flux de démonstration (contenu synthétique, hors base). */
function demoVideo() {
  const mpd = join(CONTENT_DIR, 'dash', 'stream.mpd');
  if (!existsSync(mpd)) return null;
  let renditions = null;
  let durationSec = 120;
  try {
    const manifest = JSON.parse(readFileSync(join(CONTENT_DIR, 'dash', 'ladder.json'), 'utf8'));
    renditions = manifest.video.map((v) => ({ height: v.height, kbps: v.kbps }));
    durationSec = manifest.durationSeconds;
  } catch { /* ladder.json absent : valeurs par défaut */ }
  return {
    id: 'demo',
    title: 'Démo — flux synthétique (testsrc2, 2 min)',
    status: 'ready',
    mpdPath: '/content/dash/stream.mpd',
    posterPath: null,
    durationSec,
    renditions,
  };
}

function videoToPublic(r) {
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    mpdPath: r.mpd_path,
    posterPath: r.poster_path,
    durationSec: r.duration_sec,
    renditions: r.renditions ? JSON.parse(r.renditions) : null,
  };
}

/** Catalogue public : vidéos prêtes ET non masquées + éventuel flux de démo. */
app.get('/api/videos', (_req, res) => {
  const rows = db.prepare(
    "SELECT * FROM videos WHERE status = 'ready' AND hidden = 0 ORDER BY created_at DESC"
  ).all();
  const videos = rows.map(videoToPublic);
  const demo = demoVideo();
  if (demo) videos.unshift(demo);
  res.json(videos);
});

/** Vue administrateur : toutes les vidéos, y compris en cours de transcodage. */
app.get('/api/admin/videos', requireAdmin, (_req, res) => {
  const rows = db.prepare('SELECT * FROM videos ORDER BY created_at DESC').all();
  res.json(rows.map((r) => ({
    ...videoToPublic(r),
    hidden: !!r.hidden,
    progress: r.progress,
    error: r.error,
    sizeBytes: r.size_bytes,
    originalName: r.original_name,
    createdAt: r.created_at,
  })));
});

// --- Modification d'une vidéo (CRUD : Update) ----------------------------------
// Corps JSON : { title?: string, hidden?: boolean } — renommage et
// masquage/affichage dans le catalogue public (les fichiers et la ladder
// restent intacts, seule la ligne SQL change).
app.patch('/api/admin/videos/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID.test(id)) return res.status(400).json({ error: 'identifiant invalide' });
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'vidéo inconnue' });

  const fields = {};
  if (typeof req.body?.title === 'string') {
    const title = req.body.title.trim().slice(0, 120);
    if (!title) return res.status(400).json({ error: 'titre vide' });
    fields.title = title;
  }
  if (typeof req.body?.hidden === 'boolean') fields.hidden = req.body.hidden ? 1 : 0;
  if (!Object.keys(fields).length) {
    return res.status(400).json({ error: 'rien à modifier (title et/ou hidden attendus)' });
  }
  const keys = Object.keys(fields);
  db.prepare(`UPDATE videos SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...keys.map((k) => fields[k]), Date.now(), id);
  broadcast({ kind: 'video', videoId: id, status: 'updated' });
  // Le manifeste doit refléter le renommage/masquage : c'est lui qui servira
  // à restaurer la ligne si la base est perdue mais les fichiers conservés.
  writeVideoMetadata(id);
  const updated = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  res.json({ ...videoToPublic(updated), hidden: !!updated.hidden });
});

// --- Upload MP4 (multipart/form-data) → file de transcodage -------------------
// multer.diskStorage : le fichier atterrit dans content/uploads/<id>.<ext>.
// Le titre est envoyé comme champ AVANT le fichier (cf. admin.ts) → il est
// déjà dans req.body quand le callback filename démarre ; l'ID de vidéo en
// est dérivé (slug lisible), avec repli sur le nom du fichier.
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) => {
      req.videoId = req.videoId ?? newVideoId(req.body?.title ?? file.originalname);
      // Extension blanchie (FFmpeg se moque de l'extension, c'est pour la lisibilité).
      const ext = /\.(mp4|mov|mkv|webm|m4v|avi)$/i.exec(file.originalname)?.[0] ?? '.mp4';
      cb(null, req.videoId + ext);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 }, // 2 Go en local (nginx), 95 Mo sur Render
  fileFilter: (_req, file, cb) => {
    const okMime = /^video\//.test(file.mimetype);
    const okExt = /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(file.originalname);
    if (okMime || okExt) cb(null, true);
    else cb(new Error('format non supporté — envoie un fichier vidéo (MP4, MOV, MKV, WebM…)'));
  },
});

/** Identifiant de vidéo : slug du titre + suffixe aléatoire court. */
function newVideoId(title) {
  const base = String(title || 'video')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'video';
  return `${base}-${randomBytes(3).toString('hex')}`;
}

app.post(
  '/api/admin/videos',
  requireAdmin,
  upload.single('file'),
  (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'aucun fichier reçu (champ « file »)' });
    const title = String(req.body?.title ?? '').trim().slice(0, 120) || req.file.originalname;
    const now = Date.now();
    db.prepare(
      `INSERT INTO videos (id, title, status, progress, upload_path, original_name, created_at, updated_at)
       VALUES (?, ?, 'processing', 0, ?, ?, ?, ?)`
    ).run(req.videoId, title, req.file.path, req.file.originalname, now, now);
    broadcast({ kind: 'video', videoId: req.videoId, status: 'processing' });
    enqueueTranscode({ id: req.videoId, title, uploadPath: req.file.path });
    res.status(201).json({ id: req.videoId, status: 'processing' });
  },
);

// --- File de transcodage : un FFmpeg à la fois (CPU borné sur une petite VM) --
let transcodeChain = Promise.resolve();
function enqueueTranscode(video) {
  transcodeChain = transcodeChain.then(() => processVideo(video)).catch((err) => {
    console.error('[collector] transcodage interrompu :', err?.message ?? err);
  });
}

async function processVideo(video) {
  const outDir = join(VIDEOS_DIR, video.id);
  const mark = (fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE videos SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), Date.now(), video.id);
  };
  try {
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const result = await transcodeToDash({
      input: video.uploadPath,
      outDir,
      onProgress: (p) => {
        mark({ progress: p });
        broadcast({ kind: 'video', videoId: video.id, status: 'processing', progress: p });
      },
    });
    mark({
      status: 'ready',
      progress: 1,
      mpd_path: `/content/videos/${video.id}/${result.mpdFile}`,
      poster_path: result.posterPath ? `/content/videos/${video.id}/${result.posterPath}` : null,
      duration_sec: result.durationSec,
      renditions: JSON.stringify(result.renditions),
      size_bytes: result.sizeBytes,
    });
    // Manifeste auxiliaire : la table SQLite peut être recréée (nouveau
    // conteneur, restauration, migration de plan) alors que les fichiers DASH
    // sont intactes. Ce fichier permet de reconstruire la ligne avec le bon
    // titre, le bon état de masquage et les bons rendus au prochain démarrage.
    writeVideoMetadata(video.id, {
      mpdFile: result.mpdFile,
      posterFile: result.posterPath || null,
      durationSec: result.durationSec,
      renditions: result.renditions,
      sizeBytes: result.sizeBytes,
    });
    broadcast({ kind: 'video', videoId: video.id, status: 'ready' });
    console.log(`[collector] vidéo prête : ${video.id} (${result.renditions.length} rendus, ${(result.sizeBytes / 1e6).toFixed(1)} Mo)`);
  } catch (err) {
    mark({ status: 'error', error: String(err?.message ?? err).slice(0, 500) });
    broadcast({ kind: 'video', videoId: video.id, status: 'error' });
    console.error(`[collector] échec du transcodage ${video.id} :`, err?.message ?? err);
  } finally {
    // La source n'est plus nécessaire une fois le DASH produit (économie disque).
    rmSync(video.uploadPath, { force: true });
  }
}

// --- Suppression d'une vidéo ---------------------------------------------------
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,60}$/; // anti path-traversal
app.delete('/api/admin/videos/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID.test(id)) return res.status(400).json({ error: 'identifiant invalide' });
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'vidéo inconnue' });
  // Un FFmpeg écrit encore dans le dossier de sortie : le supprimer
  // produirait une vidéo fantôme (fichiers recréés après le DELETE) et le
  // transcodage mettrait à jour une ligne inexistante. On refuse proprement.
  if (row.status === 'processing') {
    return res.status(409).json({
      error: 'transcodage en cours — attends la fin (ou redémarre le service) avant de supprimer',
    });
  }
  rmSync(join(VIDEOS_DIR, id), { recursive: true, force: true });
  if (row.upload_path) rmSync(row.upload_path, { force: true });
  db.prepare('DELETE FROM videos WHERE id = ?').run(id);
  broadcast({ kind: 'video', videoId: id, status: 'deleted' });
  res.json({ ok: true });
});

// ============================================================================
// Télémétrie QoE (endpoints inchangés ; la lecture est réservée à l'admin)
// ============================================================================
app.post('/api/v1/sessions', (req, res) => {
  const b = req.body ?? {};
  const id = randomUUID();
  db.prepare(
    `INSERT INTO sessions (id, created_at, algo, scenario, run_id, video, base_url, user_agent, href)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, Date.now(), b.algo ?? null, b.scenario ?? null, b.runId ?? null,
        b.video ?? null, b.baseUrl ?? null, b.userAgent ?? null, b.href ?? null);
  broadcast({ kind: 'session', sessionId: id, algo: b.algo, scenario: b.scenario });
  res.status(201).json({ id });
});

app.post('/api/v1/sessions/:id/events', (req, res) => {
  const { id } = req.params;
  const exists = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id);
  if (!exists) return res.status(404).json({ error: 'session inconnue' });

  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  const insert = db.prepare('INSERT INTO events (session_id, ts, type, payload) VALUES (?, ?, ?, ?)');
  // Transaction manuelle : node:sqlite n'a pas de méthode transaction()
  // (contrairement à better-sqlite3) → BEGIN / COMMIT / ROLLBACK explicites.
  // BEGIN IMMEDIATE évite qu'un autre processus (script d'analyse, sauvegarde)
  // modifie la base entre le début et la fin du lot. Le drapeau `began` est
  // indispensable : si BEGIN échoue (base verrouillée), un ROLLBACK inconditionnel
  // levait « cannot rollback - no transaction is active » et tuait le service.
  let began = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;
    for (const e of events) {
      if (!e || typeof e.type !== 'string') continue;
      insert.run(id, typeof e.ts === 'number' ? e.ts : Date.now(), e.type,
                 JSON.stringify(e.payload ?? {}));
    }
    db.exec('COMMIT');
    began = false;
  } catch (err) {
    if (began) {
      try { db.exec('ROLLBACK'); } catch { /* transaction déjà fermée */ }
    }
    throw err;
  }
  for (const e of events) broadcast({ kind: 'event', sessionId: id, event: e });
  res.json({ stored: events.length });
});

app.post('/api/v1/sessions/:id/end', (req, res) => {
  const { id } = req.params;
  const summary = computeSummary(id);
  db.prepare('UPDATE sessions SET ended_at = ?, summary = ? WHERE id = ?')
    .run(Date.now(), JSON.stringify({ ...summary, ...(req.body ?? {}) }), id);
  broadcast({ kind: 'session_end', sessionId: id });
  res.json(summary);
});

// Lecture / analyse : administrateur uniquement (page admin → cookie).
app.get('/api/v1/sessions', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM sessions ORDER BY created_at DESC LIMIT 500').all();
  const full = String(req.query.full ?? '') === '1';
  res.json(rows.map((r) => ({
    ...r,
    summary: r.summary ? JSON.parse(r.summary) : (full ? computeSummary(r.id) : undefined),
  })));
});

app.get('/api/v1/sessions/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'session inconnue' });
  const events = db.prepare('SELECT ts, type, payload FROM events WHERE session_id = ? ORDER BY id')
    .all(row.id).map((e) => ({ ts: e.ts, type: e.type, payload: JSON.parse(e.payload) }));
  res.json({ ...row, summary: row.summary ? JSON.parse(row.summary) : computeSummary(row.id), events });
});

app.get('/api/v1/sessions/:id/events.csv', requireAdmin, (req, res) => {
  const events = db.prepare('SELECT ts, type, payload FROM events WHERE session_id = ? ORDER BY id')
    .all(req.params.id);
  const csvEscape = (v) => {
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = ['ts,type,payload'];
  for (const e of events) lines.push([e.ts, e.type, JSON.stringify(JSON.parse(e.payload))].map(csvEscape).join(','));
  res.type('text/csv').send(lines.join('\n'));
});

app.get('/api/v1/export/summary.csv', requireAdmin, (_req, res) => {
  const rows = db.prepare('SELECT id, algo, scenario, run_id, created_at, summary FROM sessions ORDER BY created_at').all();
  const cols = ['session_id', 'algo', 'scenario', 'run_id', 'created_at', 'segments', 'startup_ms',
    'rebuffer_count', 'rebuffer_total_ms', 'switch_count', 'mean_bitrate_kbps', 'mean_throughput_kbps',
    'dropped_frames', 'qoe_mean_quality', 'qoe_linear'];
  const esc = (v) => { const s = String(v ?? ''); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [cols.join(',')];
  for (const r of rows) {
    const s = r.summary ? JSON.parse(r.summary) : {};
    lines.push([
      r.id, r.algo, r.scenario, r.run_id, r.created_at,
      s.segmentsDownloaded, s.startupMs, s.rebufferCount, s.rebufferTotalMs, s.switchCount,
      s.meanPlayedBitrateKbps, s.meanThroughputKbps, s.droppedFrames,
      s.qoe?.meanQuality, s.qoe?.qoeLinear,
    ].map(esc).join(','));
  }
  res.type('text/csv').send(lines.join('\n'));
});

// --- GET /api/v1/stream (SSE temps réel, admin) --------------------------------
app.get('/api/v1/stream', requireAdmin, (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  sseClients.add(res);
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* noop */ } }, 15000);
  req.on('close', () => { clearInterval(heartbeat); sseClients.delete(res); });
});

// --- Diagnostic (public) : état du service pour le guide de déploiement -------
app.get('/api/health', (_req, res) => {
  const ready = db.prepare("SELECT COUNT(*) AS n FROM videos WHERE status = 'ready'").get().n;
  res.json({
    ok: true,
    ffmpeg: ffmpegAvailable(),
    videosReady: Number(ready),
    contentDir: CONTENT_DIR,
  });
});

// ============================================================================
// Service statique intégré — déploiement SANS nginx (Render, cf. DEPLOY-RENDER.md)
// ----------------------------------------------------------------------------
// Le TLS et HTTP/2 sont terminés par l'edge Render ; le collecteur sert donc
// aussi la PWA (/app) et le contenu DASH (/content). Derrière le nginx local,
// ces routes existent mais ne sont jamais empruntées (nginx sert /app/ et
// /content/ lui-même et ne proxifie que /api/).
// Caches identiques à nginx : MPD revalidé (RFC 9110 §13), segments et assets
// hachés immuables ; express.static honore les requêtes Range (RFC 9110 §14).
// ============================================================================
const CLIENT_DIST = process.env.CLIENT_DIST ?? join(ROOT, '..', 'client', 'dist');
if (existsSync(CLIENT_DIST)) {
  // HTML revalidé (redéploiement visible), assets hachés en cache long.
  app.use('/app', express.static(CLIENT_DIST, {
    setHeaders: (res, filePath) => {
      res.set('Cache-Control', filePath.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable');
    },
  }));
}
// Les sources MP4 en cours de transcodage vivent dans content/uploads/ : elles
// ne doivent JAMAIS être téléchargeables publiquement (contournement du
// catalogue et fuite de la source). Seuls /content/dash et /content/videos
// sont exposés.
app.use('/content/uploads', (_req, res) => {
  res.status(404).json({ error: 'ressource non publique' });
});
if (existsSync(CONTENT_DIR)) {
  app.use('/content', express.static(CONTENT_DIR, {
    setHeaders: (res, filePath) => {
      res.set('Cache-Control', filePath.endsWith('.mpd') ? 'no-cache' : 'public, max-age=31536000, immutable');
    },
  }));
}
// Racine → catalogue (même comportement que la location = / de nginx).
app.get('/', (_req, res) => res.redirect(302, '/app/'));

// --- Gestion d'erreurs (multer, limites, erreurs internes) --------------------
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `fichier trop volumineux (max ${MAX_UPLOAD_MB} Mo)`
      : `upload refusé : ${err.message}`;
    return res.status(400).json({ error: message });
  }
  if (err?.status) return res.status(err.status).json({ error: err.message });
  console.error('[collector] erreur :', err?.message ?? err);
  res.status(500).json({ error: 'erreur interne' });
});

// ============================================================================
// Persistance — réconciliation au démarrage
// ----------------------------------------------------------------------------
// Deux sources de vérité coexistent : la table SQLite (métadonnées) et le
// dossier `content/videos/<id>/` (fichiers DASH). Selon l'hébergement, l'une
// peut survivre à l'autre après un arrêt/redeploy. Au boot on réconcilie :
//   1. dossier DASH complet sans ligne SQLite → ligne recréée en `ready` ;
//   2. ligne `processing` dont le transcodage était terminé → `ready` ;
//   3. ligne `processing` orpheline avec le MP4 source encore présent → relance ;
//   4. ligne `processing` orpheline sans source → `error` (visible par l'admin) ;
//   5. ligne `ready` dont les fichiers ont disparu → `error` (donc retirée du
//      catalogue public, qui ne montre que les vidéos `ready`).
//
// Un manifeste caché `<id>/.metadata.json` conserve titre, masquage et rendus :
// la restauration est fidèle même si le titre avait été modifié via le CRUD.
// Les fichiers « dot » ne sont pas servis par express.static (dotfiles ignorés).
// ============================================================================
const METADATA_FILE = '.metadata.json';

/** Lit le manifeste d'une vidéo ; {} si absent (vidéos créées avant cette version). */
function readVideoMetadata(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, METADATA_FILE), 'utf8'));
  } catch {
    return {};
  }
}

/** Écrit/rafraîchit le manifeste à partir de la ligne SQLite courante. */
function writeVideoMetadata(id, extra = {}) {
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  const dir = join(VIDEOS_DIR, id);
  if (!row || !existsSync(dir)) return;
  const previous = readVideoMetadata(dir);
  const meta = {
    ...previous,
    id,
    title: row.title,
    hidden: row.hidden ? 1 : 0,
    originalName: row.original_name ?? null,
    createdAt: row.created_at,
    ...extra,
  };
  writeFileSync(join(dir, METADATA_FILE), JSON.stringify(meta, null, 2));
}

/** titre lisible par défaut quand ni SQLite ni manifeste ne sont disponibles. */
function titleFromId(id) {
  return id.replace(/-[a-f0-9]{6}$/i, '')
    .split('-').filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ') || id;
}

/** Infos récupérables depuis un MPD FFmpeg (ISO/IEC 23009-1) sans ffprobe. */
function parseMpdInfo(file) {
  const xml = readFileSync(file, 'utf8');
  const duration = /(?:mediaPresentationDuration|duration)\s*=\s*"PT([\d.]+)S"/.exec(xml)?.[1];
  const renditions = [];
  const seen = new Set();
  for (const match of xml.matchAll(/<Representation\b([^>]*)>/g)) {
    const attrs = match[1];
    const bandwidth = Number(/bandwidth\s*=\s*"(\d+)"/.exec(attrs)?.[1]);
    const height = Number(/height\s*=\s*"(\d+)"/.exec(attrs)?.[1]);
    // Les Representation audio n'ont pas de hauteur → on ne garde que la vidéo.
    if (!bandwidth || !height || seen.has(height)) continue;
    seen.add(height);
    renditions.push({ height, kbps: Math.round(bandwidth / 1000) });
  }
  renditions.sort((a, b) => a.height - b.height);
  return {
    durationSec: duration ? Number(duration) : null,
    renditions,
  };
}

function reconcileVideosOnBoot() {
  let entries = [];
  try {
    entries = readdirSync(VIDEOS_DIR, { withFileTypes: true });
  } catch {
    return; // dossier pas encore créé : rien à réconcilier
  }

  const completeIds = new Set();
  let restored = 0;
  let repaired = 0;

  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    const id = entry.name;
    const dir = join(VIDEOS_DIR, id);
    let files = [];
    try { files = readdirSync(dir); } catch { continue; }
    const mpdFile = files.find((f) => f.toLowerCase().endsWith('.mpd'));
    if (!mpdFile) continue; // transcodage encore en cours : on ne touche pas

    completeIds.add(id);
    const meta = readVideoMetadata(dir);
    const info = parseMpdInfo(join(dir, mpdFile));
    const extra = {
      mpdFile: meta.mpdFile || mpdFile,
      posterFile: meta.posterFile ?? (files.includes('poster.jpg') ? 'poster.jpg' : null),
      durationSec: Number(meta.durationSec) || info.durationSec || null,
      renditions: Array.isArray(meta.renditions) && meta.renditions.length
        ? meta.renditions : info.renditions,
    };
    const mpdPath = `/content/videos/${id}/${extra.mpdFile}`;
    const posterPath = extra.posterFile ? `/content/videos/${id}/${extra.posterFile}` : null;
    const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);

    if (!row) {
      const createdAt = Number(meta.createdAt) || Date.now();
      db.prepare(
        `INSERT INTO videos
           (id, title, status, progress, mpd_path, poster_path, duration_sec,
            renditions, upload_path, original_name, hidden, created_at, updated_at)
         VALUES (?, ?, 'ready', 1, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      ).run(
        id,
        meta.title || titleFromId(id),
        mpdPath,
        posterPath,
        extra.durationSec,
        JSON.stringify(extra.renditions),
        meta.originalName ?? null,
        meta.hidden ? 1 : 0,
        createdAt,
        Date.now(),
      );
      // On écrit le manifeste dès la restauration : une seconde perte de la
      // base ne doit pas dégrader le titre restauré en slug.
      writeVideoMetadata(id, extra);
      restored++;
    } else {
      if (row.status !== 'ready') {
        const renditions = extra.renditions.length
          ? extra.renditions
          : (row.renditions ? JSON.parse(row.renditions) : []);
        db.prepare(
          `UPDATE videos SET status = 'ready', progress = 1, error = NULL,
             mpd_path = ?, poster_path = ?, duration_sec = ?, renditions = ?, updated_at = ?
           WHERE id = ?`
        ).run(mpdPath, posterPath, extra.durationSec ?? row.duration_sec,
          JSON.stringify(renditions), Date.now(), id);
        repaired++;
      }
      // Les vidéos créées avant l'ajout du manifeste n'en ont pas : on le
      // construit à partir de la ligne SQLite, sans écraser le titre choisi.
      writeVideoMetadata(id, extra);
    }
  }

  let requeued = 0;
  let marked = 0;
  for (const row of db.prepare(
    "SELECT id, title, status, upload_path FROM videos WHERE status <> 'error'"
  ).all()) {
    if (completeIds.has(row.id)) continue;
    if (row.status === 'processing' && row.upload_path && existsSync(row.upload_path)) {
      // Arrêt pendant l'encodage : la source existe encore, on reprend le travail.
      enqueueTranscode({ id: row.id, title: row.title, uploadPath: row.upload_path });
      requeued++;
      continue;
    }
    const message = row.status === 'processing'
      ? 'transcodage interrompu par un redémarrage — source introuvable, ré-uploader la vidéo'
      : 'fichiers DASH introuvables après redémarrage — ré-uploader la vidéo';
    db.prepare("UPDATE videos SET status = 'error', error = ?, updated_at = ? WHERE id = ?")
      .run(message, Date.now(), row.id);
    marked++;
  }

  if (restored || repaired || requeued || marked) {
    console.log(
      `[collector] réconciliation vidéos : ${restored} restaurée(s), ${repaired} réparée(s), ` +
      `${requeued} transcodage(s) relancé(s), ${marked} marquée(s) en erreur`,
    );
  }
}
reconcileVideosOnBoot();

app.listen(PORT, () => {
  console.log(`[collector] API sur http://localhost:${PORT}/api — FFmpeg : ${ffmpegAvailable() ? 'OK' : 'INTROUVABLE'}`);
  console.log(`[collector] SQLite : ${join(DATA_DIR, 'telemetry.db')} — contenu : ${CONTENT_DIR}`);
});
