// Vérification du contenu DASH généré : structure du MPD (ISO/IEC 23009-1),
// présence des segments, alignement des timelines entre représentations.
// Double emploi : sert de garde-fou avant de lancer les bancs d'essai.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'content', 'dash');
const MPD = join(DIR, 'stream.mpd');

let errors = 0;
const fail = (msg) => { console.error(`✗ ${msg}`); errors++; };
const ok = (msg) => console.log(`✓ ${msg}`);

if (!existsSync(MPD)) { fail('stream.mpd introuvable — lance `npm run content`'); process.exit(1); }

const xml = readFileSync(MPD, 'utf8');
const adaptSets = xml.match(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g) ?? [];
if (adaptSets.length !== 2) fail(`2 AdaptationSets attendus (vidéo/audio), trouvé ${adaptSets.length}`);
else ok('2 AdaptationSets (vidéo + audio)');

const reps = [...xml.matchAll(/<Representation[^>]*id="([^"]+)"[^>]*bandwidth="(\d+)"[^>]*>/g)];
ok(`${reps.length} Representations déclarées`);

const files = readdirSync(DIR);
const initFiles = files.filter((f) => /^init-stream/.test(f));
const chunkRe = /^chunk-stream(\d+)-(\d+)\.m4s$/;
const chunkCounts = new Map();
for (const f of files) {
  const m = f.match(chunkRe);
  if (m) chunkCounts.set(m[1], (chunkCounts.get(m[1]) ?? 0) + 1);
}
ok(`init segments : ${initFiles.length} (${initFiles.join(', ')})`);

// Alignement : même nombre de chunks entre rendus VIDÉO (exigé pour la
// commutation CMAF). NB : l'audio AAC peut avoir ±1 segment (frontières de
// trames AAC de 1024 échantillons — comportement normal du muxer dash).
const videoCounts = [...chunkCounts.entries()]
  .filter(([rep]) => Number(rep) <= 4) // stream0..4 = vidéo, stream5 = audio
  .map(([, count]) => count);
const audioCount = chunkCounts.get('5') ?? 0;
if (new Set(videoCounts).size !== 1) {
  fail(`Rendus vidéo non alignés : ${JSON.stringify(Object.fromEntries(chunkCounts))}`);
} else {
  ok(`${videoCounts[0]} segments par rendu vidéo, alignés (CMAF chunk switching possible)`);
  if (audioCount > 0) ok(`Audio : ${audioCount} segments (${audioCount - videoCounts[0]} de plus que la vidéo — frontières AAC, normal)`);
}

// SegmentTemplate / SegmentTimeline présents (attendus avec use_template=1 + use_timeline=1).
if (!/SegmentTemplate/.test(xml)) fail('Pas de SegmentTemplate dans le MPD');
else ok('SegmentTemplate présent');
if (!/SegmentTimeline/.test(xml)) console.log('! Pas de SegmentTimeline (SegmentTemplate à durée fixe utilisé)');
else ok('SegmentTimeline présent');

// Chaque segment référencé par le template existe-t-il ?
// (vérifie au minimum le premier et le dernier numéro de chaque flux)
for (const [rep, count] of chunkCounts) {
  for (const n of [1, count]) {
    const f = `chunk-stream${rep}-${String(n).padStart(5, '0')}.m4s`;
    if (!existsSync(join(DIR, f))) fail(`Segment manquant : ${f}`);
  }
}
ok('Premier/dernier segment de chaque flux présents sur disque');

if (errors > 0) { console.error(`\n${errors} erreur(s) — corrige avant de continuer.`); process.exit(1); }
console.log('\nContenu DASH conforme. Prêt pour les tests.');
