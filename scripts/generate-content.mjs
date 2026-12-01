// ============================================================================
// Génération du contenu de test MPEG-DASH (ISO/IEC 23009-1)
// ----------------------------------------------------------------------------
// - Source synthétique déterministe (testsrc2 + sine) → reproductibilité des mesures.
// - Échelle (ladder) de 5 rendus vidéo H.264/AVC (High) + 1 piste audio AAC-LC.
// - Segments fMP4 (ISO BMFF / CMAF, ISO/IEC 23000-19) de 2 s, GOP aligné (60 @ 30fps)
//   → commutation de qualité fluide au niveau chunk (CMAF chunk switching).
// - MPD avec SegmentTemplate + SegmentTimeline (muxer dash de FFmpeg).
// Sortie : content/dash/{stream.mpd, init-stream*.m4s, chunk-stream*.m4s}
// ============================================================================
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, existsSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFFmpeg } from './ffmpeg-path.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'content', 'dash');

// --- Paramètres du contenu (documentés dans JOURNAL.md) ---------------------
// Durée du média. 120 s par défaut (démo déployée). Pour l'évaluation avec
// coupure à 2 min, générer un média plus long : CONTENT_DURATION_S=240 npm run content
// → 2 min de régime nominal puis 2 min après le plafonnement du débit.
const DURATION_S = Math.max(10, Number(process.env.CONTENT_DURATION_S ?? 120));
const FPS = 30;           // images/s → GOP = 60 images = 2 s exactement
const SEG_DUR = 2;        // durée de segment (CMAF chunk aligned)
const AUDIO_KBPS = 128;

// Échelle de débits : 5 rendus H.264, du 240p au 1080p (dimensions paires pour yuv420p)
const LADDER = [
  { width: 426,  height: 240,  kbps: 300  },
  { width: 640,  height: 360,  kbps: 600  },
  { width: 854,  height: 480,  kbps: 1000 },
  { width: 1280, height: 720,  kbps: 2000 },
  { width: 1920, height: 1080, kbps: 4000 },
];

const ff = resolveFFmpeg();
if (!ff) {
  console.error('FFmpeg introuvable — lance `npm run setup` d\'abord (winget install Gyan.FFmpeg).');
  process.exit(1);
}

// --- Construction de la commande --------------------------------------------
// Les rendus sont mappés du plus bas débit au plus haut : le flux de sortie N
// devient la représentation d'id N dans le MPD produit par le muxer dash.
const filterParts = LADDER.map((r, i) =>
  `[0:v]scale=${r.width}:${r.height}:flags=lanczos,format=yuv420p[v${i}]`
);
const maps = LADDER.flatMap((_, i) => ['-map', `[v${i}]`]).concat(['-map', '1:a']);

// Paramètres d'encodage x264 : GOP fixe et aligné, pas de scenecut
// (indispensable pour que les frontières de segments coïncident entre rendus).
const videoCommon = [
  '-c:v', 'libx264',
  '-preset', 'veryfast',
  '-profile:v', 'high',     // H.264 High profile
  '-g', String(FPS * SEG_DUR),      // GOP = 1 segment
  '-keyint_min', String(FPS * SEG_DUR),
  '-sc_threshold', '0',     // désactive les keyframes de scenecut
];
const perStream = LADDER.flatMap((r, i) => [
  `-b:v:${i}`, `${r.kbps}k`,
  `-maxrate:v:${i}`, `${r.kbps}k`,   // CBR-ish : débit prévisible pour l'ABR
  `-bufsize:v:${i}`, `${r.kbps * 2}k`,
]);

const args = [
  '-y', '-hide_banner',
  // Entrées : source vidéo synthétique 1080p30 + tonalité audio 440 Hz
  '-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=${FPS}:duration=${DURATION_S}`,
  '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${DURATION_S}`,
  '-filter_complex', filterParts.join(';'),
  ...maps,
  ...videoCommon,  ...perStream,
  '-c:a', 'aac', '-b:a', `${AUDIO_KBPS}k`, '-ac', '2', '-ar', '48000',
  // --- Muxer DASH (ISO/IEC 23009-1) ---
  '-f', 'dash',
  '-seg_duration', String(SEG_DUR),   // segments de 2 s
  '-window_size', '0',                 // VOD : tous les segments restent sur disque
  '-extra_window_size', '0',
  '-remove_at_exit', '0',
  '-use_template', '1',                // SegmentTemplate avec $Number$
  '-use_timeline', '1',                // + SegmentTimeline (nombres exacts par représentation)
  '-dash_segment_type', 'mp4',         // fMP4 (ISO BMFF)
  '-adaptation_sets', 'id=0,streams=v id=1,streams=a', // AdaptationSet vidéo / audio
  join(OUT_DIR, 'stream.mpd'),
];

// --- Exécution ----------------------------------------------------------------
if (existsSync(OUT_DIR)) {
  console.log(`Nettoyage de ${OUT_DIR}`);
  rmSync(OUT_DIR, { recursive: true, force: true });
}
mkdirSync(OUT_DIR, { recursive: true });

console.log(`Génération DASH : ${LADDER.length} rendus × ${DURATION_S}s, segments ${SEG_DUR}s → ${OUT_DIR}`);
console.log(`Commande : ${ff.cmd} ${args.join(' ').slice(0, 160)}...`);

const t0 = Date.now();
// NB : le muxer dash écrit les chunks relativement au répertoire de travail,
// on lance donc ffmpeg directement DANS le répertoire de sortie.
const proc = spawn(ff.cmd, args.map((a) => (a === join(OUT_DIR, 'stream.mpd') ? 'stream.mpd' : a)), {
  cwd: OUT_DIR,
  stdio: ['ignore', 'inherit', 'inherit'],
});
proc.on('exit', (code) => {
  if (code !== 0) {
    console.error(`FFmpeg a échoué (code ${code}).`);
    process.exit(code ?? 1);
  }
  const dt = (Date.now() - t0) / 1000;
  // Recensement des fichiers produits + métadonnées du ladder pour le banc d'essai
  const files = readdirSync(OUT_DIR);
  const videoChunks = files.filter((f) => /^chunk-stream0-/.test(f)).length;
  const manifest = {
    generatedAt: new Date().toISOString(),
    durationSeconds: DURATION_S,
    segmentSeconds: SEG_DUR,
    fps: FPS,
    segmentsPerRepresentation: videoChunks,
    audioKbps: AUDIO_KBPS,
    ffmpeg: spawnSync(ff.cmd, ['-version'], { encoding: 'utf8' }).stdout.split('\n')[0],
    video: LADDER.map((r, i) => ({ id: String(i), ...r, totalKbps: r.kbps })),
    files: { total: files.length },
  };
  writeFileSync(join(OUT_DIR, 'ladder.json'), JSON.stringify(manifest, null, 2));
  const sizeMb = readdirSync(OUT_DIR).reduce((acc, f) => acc + statSync(join(OUT_DIR, f)).size, 0) / 1e6;
  console.log(`OK en ${dt.toFixed(1)}s — ${files.length} fichiers, ${sizeMb.toFixed(1)} Mo, ${videoChunks} segments/rendu`);
});
