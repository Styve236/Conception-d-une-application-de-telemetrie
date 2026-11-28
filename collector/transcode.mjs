// ============================================================================
// Transcodage vidéo côté serveur : MP4 → MPEG-DASH (ISO/IEC 23009-1).
// ----------------------------------------------------------------------------
// Même échelle (ladder) que scripts/generate-content.mjs :
//   5 rendus H.264/AVC High (240p→1080p, 300k→4000k) + audio AAC-LC 128k,
//   segments fMP4 (CMAF) de 2 s, GOP aligné sur les frontières de segments
//   (keyframes forcées toutes les 2 s + scenecut désactivé) → commutation de
//   qualité fluide au niveau chunk.
// Différences avec le script de génération (source synthétique) :
//   - source quelconque (résolution/fps inconnus) → sondage ffprobe d'abord,
//     rendus filtrés pour ne jamais SUR-échantillonner la source ;
//   - keyframes forcées par expression temporelle (-force_key_frames) plutôt
//     que GOP fixe en images (robuste quel que soit le fps de la source) ;
//   - poster JPEG extrait d'une frame (~10 % de la durée) pour le catalogue.
// Le muxer dash de FFmpeg écrit les chunks relativement au répertoire de
// travail → spawn avec cwd = répertoire de sortie (voir generate-content).
// ============================================================================
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// --- Échelle de rendus (hauteur cible + débit vidéo), du bas vers le haut ----
export const LADDER = [
  { height: 240, kbps: 300 },
  { height: 360, kbps: 600 },
  { height: 480, kbps: 1000 },
  { height: 720, kbps: 2000 },
  { height: 1080, kbps: 4000 },
];

const SEG_DUR = 2;      // durée de segment (CMAF chunk aligned)
const AUDIO_KBPS = 128;

// --- Résolution des binaires FFmpeg/ffprobe ---------------------------------
// Ordre : variable d'env (conteneur Docker) → PATH → paquets WinGet (Windows).
function findBinary(dir, name, depth = 3) {
  if (depth < 0 || !existsSync(dir)) return null;
  let entries;
  try { entries = readdirSync(dir); } catch { return null; }
  for (const entry of entries) {
    const full = join(dir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isFile() && entry.toLowerCase() === name) return full;
    if (st.isDirectory()) {
      const found = findBinary(full, name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

function resolveBinary(base) {
  // 1) Répertoire explicite (FFMPEG_PATH=…\ffmpeg.exe → ffprobe à côté)
  const envPath = process.env.FFMPEG_PATH;
  if (envPath) {
    const guess = join(envPath, '..', base + (process.platform === 'win32' ? '.exe' : ''));
    if (existsSync(guess)) return guess;
  }
  // 2) Dans le PATH
  const probe = spawnSync(base, ['-version'], { encoding: 'utf8' });
  if (probe.status === 0) return base;
  // 3) Paquets WinGet (installation locale de dev sous Windows)
  if (process.platform === 'win32') {
    const pkgRoot = join(homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
    if (existsSync(pkgRoot)) {
      for (const dir of readdirSync(pkgRoot)) {
        const found = findBinary(join(pkgRoot, dir), base + '.exe', 3);
        if (found) return found;
      }
    }
  }
  return null;
}

const FFMPEG = resolveBinary('ffmpeg');
const FFPROBE = resolveBinary('ffprobe');

/** FFmpeg est-il utilisable sur cette machine ? */
export function ffmpegAvailable() {
  return FFMPEG !== null;
}

// --- Sondage de la source (ffprobe) -------------------------------------------
/**
 * Analyse la vidéo source : durée, résolution, fps, présence d'une piste audio.
 * @returns {{ durationSec: number, width: number, height: number, fps: number, hasAudio: boolean }}
 */
export function probeVideo(file) {
  if (!FFPROBE) throw new Error('ffprobe introuvable sur le serveur');
  const res = spawnSync(FFPROBE, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`ffprobe a échoué : ${(res.stderr || '').trim().slice(0, 300)}`);
  const data = JSON.parse(res.stdout);
  const video = (data.streams ?? []).find((s) => s.codec_type === 'video');
  if (!video) throw new Error('Aucune piste vidéo dans le fichier');
  const audio = (data.streams ?? []).some((s) => s.codec_type === 'audio');
  const [num, den] = String(video.avg_frame_rate ?? '30/1').split('/').map(Number);
  const fps = den > 0 ? num / den : 30;
  return {
    durationSec: Number(data.format?.duration ?? 0) || 0,
    width: video.width ?? 0,
    height: video.height ?? 0,
    fps: Math.round(fps * 100) / 100,
    hasAudio: audio,
  };
}

/**
 * Rendus effectivement encodés : jamais au-dessus de la résolution source,
 * et jamais au-dessus de TRANSCODE_MAX_HEIGHT (borne CPU/RAM — indispensable
 * sur le plan gratuit Render : 512 Mo / 0,1 CPU pour un x264 1080p).
 */
function ladderFor(source) {
  const cap = Number(process.env.TRANSCODE_MAX_HEIGHT ?? 1080);
  const maxHeight = Number.isFinite(cap) && cap >= 240 ? cap : 1080;
  const usable = LADDER.filter((r) => r.height <= source.height && r.height <= maxHeight);
  // Source plus petite que 240p → un seul rendu à la résolution de la source.
  if (!usable.length) {
    const height = Math.max(2 * Math.round(Math.min(source.height, maxHeight) / 2), 2);
    return [{ height, kbps: Math.min(300, source.kbps ?? 300) }];
  }
  return usable;
}

// --- Transcodage ---------------------------------------------------------------
/**
 * Transcode `input` en DASH dans `outDir` (créé au besoin).
 * @param {object} opts
 * @param {string} opts.input     chemin du fichier source (MP4…)
 * @param {string} opts.outDir    répertoire de sortie (contenu DASH + poster)
 * @param {(progress:number)=>void} [opts.onProgress] progression 0..1
 * @returns {Promise<{durationSec:number, renditions:{height:number,kbps:number}[], posterPath:string, sizeBytes:number, mpdFile:string}>}
 */
export function transcodeToDash({ input, outDir, onProgress }) {
  if (!FFMPEG) return Promise.reject(new Error('FFmpeg introuvable sur le serveur (conteneur Docker : vérifier le Dockerfile)'));
  const info = probeVideo(input);
  const ladder = ladderFor(info);

  // Une même entrée [0:v] peut alimenter plusieurs chaînes de filtres
  // (pattern éprouvé de scripts/generate-content.mjs) : PAS de split — un
  // split mal construit crée des sorties de filtre orphelines que FFmpeg
  // encode en rendus supplémentaires. Largeur auto (-2 : arrondie paire),
  // hauteur fixée par la ladder.
  const filterComplex = ladder
    .map((r, i) => `[0:v]scale=-2:${r.height}:flags=lanczos,format=yuv420p[vo${i}]`)
    .join(';');
  const maps = ladder.flatMap((_r, i) => ['-map', `[vo${i}]`]);
  if (info.hasAudio) maps.push('-map', '0:a:0');

  const perStream = ladder.flatMap((r, i) => [
    `-b:v:${i}`, `${r.kbps}k`,
    `-maxrate:v:${i}`, `${r.kbps}k`,    // CBR-ish : débit prévisible pour l'ABR
    `-bufsize:v:${i}`, `${r.kbps * 2}k`,
  ]);
  const adaptationSets = info.hasAudio
    ? 'id=0,streams=v id=1,streams=a'
    : 'id=0,streams=v';

  const args = [
    '-y', '-hide_banner', '-nostdin',
    '-i', input,
    '-filter_complex', filterComplex,
    ...maps,
    // x264 : High profile, scenecut désactivé + keyframes forcées toutes les
    // 2 s → frontières de segments alignées entre rendus (commutation CMAF).
    '-c:v', 'libx264',
    // Preset configurable : « ultrafast » divise le CPU par ~2 sur Render Free.
    '-preset', process.env.TRANSCODE_PRESET || 'veryfast', '-profile:v', 'high',
    '-sc_threshold', '0',
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    ...perStream,
    ...(info.hasAudio ? ['-c:a', 'aac', '-b:a', `${AUDIO_KBPS}k`, '-ac', '2', '-ar', '48000'] : []),
    // --- Muxer DASH (ISO/IEC 23009-1) ---
    '-f', 'dash',
    '-seg_duration', String(SEG_DUR),
    '-window_size', '0',            // VOD : tous les segments restent sur disque
    '-extra_window_size', '0',
    '-remove_at_exit', '0',
    '-use_template', '1',            // SegmentTemplate avec $Number$
    '-use_timeline', '1',            // + SegmentTimeline (nombres exacts par rendu)
    '-dash_segment_type', 'mp4',    // fMP4 (ISO BMFF)
    '-adaptation_sets', adaptationSets,
    'stream.mpd',                    // relatif : le muxer écrit selon le cwd
  ];

  return new Promise((resolve, reject) => {
    // NB : le muxer dash écrit les chunks relativement au répertoire de
    // travail → on lance ffmpeg directement DANS le répertoire de sortie.
    const proc = spawn(FFMPEG, args, { cwd: outDir, stdio: ['ignore', 'ignore', 'pipe'] });
    let lastProgressReport = 0;

    proc.stderr.on('data', (chunk) => {
      const text = String(chunk);
      // Ligne de progression ffmpeg : frame=… time=00:00:12.34 bitrate=…
      const m = /time=(\d+):(\d+):(\d+\.\d+)/.exec(text);
      if (m && info.durationSec > 0 && onProgress) {
        const t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        const p = Math.min(0.999, t / info.durationSec);
        // Throttle ~2 Hz : inutile de marteler la base SQLite.
        if (Date.now() - lastProgressReport > 500) {
          lastProgressReport = Date.now();
          onProgress(p);
        }
      }
    });

    proc.on('error', (err) => reject(err));
    proc.on('exit', async (code) => {
      if (code !== 0) {
        reject(new Error(`FFmpeg a échoué (code ${code})`));
        return;
      }
      try {
        // Poster : une frame vers 10 % de la durée (échelle 480px de large).
        const at = Math.max(0.5, Math.min(info.durationSec * 0.1, 30));
        const poster = spawnSync(FFMPEG, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-ss', String(at), '-i', input,
          '-frames:v', '1', '-vf', 'scale=480:-2',
          'poster.jpg',
        ], { cwd: outDir, encoding: 'utf8' });
        if (poster.status !== 0) console.warn('[transcode] poster non généré');

        // Taille totale du contenu produit (Mo → octets).
        const files = readdirSync(outDir);
        const sizeBytes = files.reduce((acc, f) => {
          try { return acc + statSync(join(outDir, f)).size; } catch { return acc; }
        }, 0);

        onProgress?.(1);
        resolve({
          durationSec: info.durationSec,
          fps: info.fps,
          renditions: ladder.map((r) => ({ height: r.height, kbps: r.kbps })),
          posterPath: existsSync(join(outDir, 'poster.jpg')) ? 'poster.jpg' : '',
          sizeBytes,
          mpdFile: 'stream.mpd',
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}
