// ============================================================================
// Suivi en TEMPS RÉEL du trafic vidéo côté serveur.
// Lit en continu les logs nginx (format « protocole ») du conteneur Docker,
// décode chaque requête et affiche :
//   - le protocole réellement négocié (HTTP/1.1, HTTP/2, HTTP/3)
//   - le segment demandé (rendu vidéo + numéro de chunk)
//   - la taille transférée et le temps de requête → débit servi
//   - les métadonnées CMCD (CTA-5004) envoyées par le lecteur :
//     br = débit du rendu demandé, bl = niveau de buffer, d = durée,
//     mtp = débit max mesuré par le client, ot = type d'objet
//   - un compteur cumulé (segments, Mo servis, débit servi moyen)
//
// Usage : npm run traffic     (nécessite le conteneur nginx : npm run stack:up)
// Arrêt : Ctrl+C
// ============================================================================
import { spawn } from 'node:child_process';

// --- Couleurs ANSI (fonctionne dans le terminal intégré VS Code) ------------
const C = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  h1: '\x1b[33m',   // HTTP/1.1 : jaune
  h2: '\x1b[36m',   // HTTP/2   : cyan
  h3: '\x1b[35m',   // HTTP/3   : magenta
  ok: '\x1b[32m',
  warn: '\x1b[93m',
  err: '\x1b[91m',
  info: '\x1b[94m',
};
const protoColor = (p) =>
  p.startsWith('HTTP/3') ? C.h3 : p.startsWith('HTTP/2') ? C.h2 : C.h1;

// --- Format de log nginx « protocole » (voir nginx/nginx.conf) ---------------
// $remote_addr [$time_local] "$request" $status $body_bytes_sent
// proto=$server_protocol rt=$request_time uct=$upstream_connect_time
// range="$http_range" etag="$sent_http_etag" cmcd="$arg_CMCD"
const LOG_RE = /^(\S+) \[([^\]]+)\] "(\S+) (\S+) (HTTP\/[\d.]+)" (\d+) (\d+|-) proto=(\S+) rt=([\d.]+|-) uct=(\S+) range="([^"]*)" etag="([^"]*)" cmcd="([^"]*)"/;

/** Décode le paramètre CMCD brut (percent-encoded) en dictionnaire. */
function parseCmcd(raw) {
  if (!raw || raw === '-') return {};
  try {
    const decoded = decodeURIComponent(raw.replace(/\+/g, ' '));
    const out = {};
    for (const part of decoded.split(',')) {
      const m = /^([a-z]+)=(.*)$/.exec(part);
      if (m) out[m[1]] = m[2].replace(/^"|"$/g, '');
      else if (part) out[part] = true; // booléen : clé seule
    }
    return out;
  } catch {
    return {};
  }
}

/** Rendus générés par scripts/generate-content.mjs (stream N → libellé). */
const RENDITIONS = {
  0: '240p·300k',
  1: '360p·600k',
  2: '480p·1000k',
  3: '720p·2000k',
  4: '1080p·4000k',
  5: 'audio·128k',
};

/** Raccourcit un chemin de segment pour l'affichage. */
function shortPath(p) {
  const m = /chunk-stream(\d+)-(\d+)\.m4s/.exec(p);
  if (m) return `chunk-s${m[1]}#${m[2]} [${RENDITIONS[m[1]] ?? '?'}]`;
  const init = /init-stream(\d+)\.m4s/.exec(p);
  if (init) return `init-s${init[1]} [${RENDITIONS[init[1]] ?? '?'}]`;
  return p.split('/').slice(-1)[0] || p;
}

// --- Compteurs cumulés -------------------------------------------------------
const totals = { requests: 0, segments: 0, bytes: 0, videoBytes: 0, timeSum: 0, firstTs: null, h1: 0, h2: 0, h3: 0, lastReset: Date.now() };
const fmtMB = (b) => (b / 1_048_576).toFixed(1);
const fmtKb = (b) => (b / 1024).toFixed(0);

/** Affiche la ligne de synthèse cumulée (réécrite à chaque requête). */
function printSummary() {
  // Débit servi moyen : bytes vidéo / temps écoulé réel (horloge murale).
  // Sur localhost, $request_time est souvent 0.000 (réponse < 1 ms) : la
  // somme des temps de requête nginx sous-estimerait tout ; le temps
  // d'horloge entre la 1re requête et maintenant est plus représentatif.
  const elapsed = totals.firstTs ? (Date.now() - totals.firstTs) / 1000 : 0;
  const servedKbps = elapsed > 0 ? Math.round((totals.videoBytes * 8) / (elapsed * 1000)) : 0;
  const protos = [
    totals.h1 ? `${C.h1}h1:${totals.h1}${C.reset}` : '',
    totals.h2 ? `${C.h2}h2:${totals.h2}${C.reset}` : '',
    totals.h3 ? `${C.h3}h3:${totals.h3}${C.reset}` : '',
  ].filter(Boolean).join(' ');
  process.stdout.write(
    `\r${C.dim}[total] ${totals.requests} req · ${totals.segments} segments · ` +
    `${fmtMB(totals.bytes)} Mo servis · débit servi ${servedKbps} kbps · ${protos}${C.reset}   `
  );
}

// --- Lecture en continu des logs Docker --------------------------------------
console.log(`${C.bold}Suivi du trafic vidéo — nginx (Ctrl+C pour arrêter)${C.reset}`);
console.log(`${C.dim}protocole · requête · statut · taille · temps · CMCD (br=rendu, bl=buffer, mtp=mesure client)${C.reset}\n`);

const child = spawn('docker', ['logs', '-f', '--tail', '15', 'abr-nginx'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});

child.stderr.on('data', (d) => {
  const msg = String(d).trim();
  if (msg && !msg.includes('signal process')) console.error(`${C.err}[docker] ${msg}${C.reset}`);
});

child.on('error', () => {
  console.error(`${C.err}Docker indisponible. Lance d'abord : npm run stack:up${C.reset}`);
  process.exit(1);
});

let buffer = '';
child.stdout.on('data', (data) => {
  buffer += String(data);
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
  }
});

function handleLine(line) {
  const m = LOG_RE.exec(line);
  if (!m) return;
  const [, ip, time, method, pathWithQuery, proto, status, bytes, serverProto, rt, uct, range, etag, cmcdRaw] = m;
  // $request de nginx contient le chemin AVEC la query (?CMCD=…) → on la
  // retire pour tester le type de fichier ; le CMCD est déjà capturé par
  // cmcd="$arg_CMCD" dans le format de log.
  const path = pathWithQuery.split('?')[0];
  const isApi = path.startsWith('/api/');
  const isSegment = path.endsWith('.m4s') || path.endsWith('.mp4') || path.endsWith('.m4a');
  const isMpd = path.endsWith('.mpd');
  const numBytes = bytes === '-' ? 0 : Number(bytes);
  const rtNum = rt === '-' ? 0 : Number(rt);

  // Compteurs (segments = chunks vidéo/audio seulement, pas l'API)
  totals.requests++;
  if (!totals.firstTs) totals.firstTs = Date.now();
  if (proto.startsWith('HTTP/3')) totals.h3++;
  else if (proto.startsWith('HTTP/2')) totals.h2++;
  else totals.h1++;
  if (isSegment) {
    totals.segments++;
    totals.bytes += numBytes;
    totals.videoBytes += numBytes;
    totals.timeSum += rtNum;
  }

  // Ligne détaillée
  const pc = protoColor(proto);
  const statusCol = status >= '500' ? C.err : status >= '400' ? C.warn : status === '304' ? C.dim : C.ok;
  // [10/Nov/2026:19:38:16 +0000] → 19:38:16 (heure locale du conteneur, UTC)
  const hour = (time.split(' ')[0].split(':').slice(1).join(':')) || time;

  if (isApi) {
    // Requêtes de télémétrie : une ligne discrète
    process.stdout.write(`\n${C.dim}${hour} ${pc}${proto}${C.reset} ${method} ${shortPath(path)} ${statusCol}${status}${C.reset} ${C.dim}(télémétrie)${C.reset}`);
  } else if (isMpd) {
    process.stdout.write(`\n${hour} ${pc}${proto}${C.reset} ${C.bold}${shortPath(path)}${C.reset} ${statusCol}${status}${C.reset} ${C.dim}manifeste${C.reset}`);
  } else if (isSegment) {
    const cmcd = parseCmcd(cmcdRaw);
    // Sur localhost, nginx répond en < 1 ms (rt=0.000) : division par zéro →
    // on affiche « local » au lieu d'un débit infini trompeur.
    const servedKbps = rtNum > 0 ? Math.round((numBytes * 8) / (rtNum * 1000)) : null;
    const parts = [
      `${hour}`,
      `${pc}${proto}${C.reset}`,
      `${C.bold}${shortPath(path)}${C.reset}`,
      `${statusCol}${status}${C.reset}`,
      `${fmtKb(numBytes)} ko`,
      `${rtNum.toFixed(3)}s`,
      servedKbps !== null ? `${C.info}${servedKbps} kbps servis${C.reset}` : `${C.dim}local${C.reset}`,
    ];
    // CMCD : ce que le LECTEUR rapporte (CTA-5004)
    // NB : bl (buffer level) est en MILLISECONDES dans la spec CTA-5004 §4.3.
    const bits = [];
    if (cmcd.ot === 'v' || cmcd.ot === 'a' || cmcd.ot === 'i') {
      if (cmcd.br) bits.push(`rendu ${cmcd.br}k`);
      if (cmcd.bl) bits.push(`buffer ${(Number(cmcd.bl) / 1000).toFixed(1)}s`);
      if (cmcd.d) bits.push(`dur ${cmcd.d}ms`);
      if (cmcd.mtp) bits.push(`client mesure ${cmcd.mtp}k`);
      if (cmcd.ot) bits.push({ v: 'vidéo', a: 'audio', i: 'init', m: 'manifeste' }[cmcd.ot] ?? cmcd.ot);
    }
    if (bits.length) parts.push(`${C.dim}[CMCD ${bits.join(' · ')}]${C.reset}`);
    if (range !== '-') parts.push(`${C.dim}range ${range}${C.reset}`);
    process.stdout.write(`\n${parts.join(' ')}`);
  } else {
    process.stdout.write(`\n${C.dim}${hour} ${pc}${proto}${C.reset} ${method} ${shortPath(path)} ${statusCol}${status}${C.reset}${C.dim} ${fmtKb(numBytes)} ko${C.reset}`);
  }
  printSummary();
}

// Sauvegarde propre des logs à l'arrêt
process.on('SIGINT', () => {
  console.log(`\n\n${C.bold}Bilan de session serveur :${C.reset}`);
  console.log(`  requêtes       : ${totals.requests}`);
  console.log(`  segments servis: ${totals.segments} (${fmtMB(totals.bytes)} Mo)`);
  console.log(`  protocoles     : h1=${totals.h1} h2=${totals.h2} h3=${totals.h3}`);
  process.exit(0);
});
