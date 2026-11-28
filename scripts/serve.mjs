// ============================================================================
// Serveur de secours (sans Docker) : HTTP/1.1 sur :8080.
// Sert le contenu DASH, l'application PWA (client/dist) et proxifie /api
// vers le collecteur :3001. CORS + Timing-Allow-Origin inclus pour que
// Resource Timing fonctionne (mesure DNS/TCP/TTFB côté client).
// Utilisé quand le daemon Docker/nginx n'est pas disponible ; nginx reste la
// référence pour HTTP/2, HTTP/3 (QUIC) et TLS 1.3.
// Usage : node scripts/serve.mjs   (après npm run build:client && npm run content)
// ============================================================================
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 8080);
const COLLECTOR = 'http://127.0.0.1:3001';

const MIME = {
  '.mpd': 'application/dash+xml',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
};

/** En-têtes communs : CORS (spec Fetch) + exposition du timing réseau. */
function baseHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, If-None-Match');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Date, ETag, Accept-Ranges');
  res.setHeader('Timing-Allow-Origin', '*');
}

/** Sert un fichier statique avec support des requêtes Range (RFC 9110 §14). */
function serveFile(req, res, filePath, extra = {}) {
  const stat = statSync(filePath);
  const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...extra };

  const range = req.headers.range;
  if (range) {
    // Requête Range : bytes=start-end (une seule plage, suffisant ici)
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
        });
        createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(filePath).pipe(res);
}

/** Proxy inverse vers le collecteur (POST télémétrie, GET sessions, SSE). */
async function proxyApi(req, res) {
  const url = new URL(req.url, COLLECTOR);
  const headers = { ...req.headers, host: url.host, 'content-length': undefined };
  delete headers['content-length'];
  const body = await new Promise((resolveBody) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
  });
  const upstream = await fetch(url, {
    method: req.method,
    headers,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    ...(req.url.includes('/stream') ? {} : {}),
  }).catch(() => null);

  if (!upstream) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'collecteur injoignable (lance `npm --prefix collector start`)' }));
    return;
  }

  const respHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!['transfer-encoding', 'content-encoding', 'connection', 'keep-alive'].includes(k)) respHeaders[k] = v;
  });
  baseHeaders(res);
  for (const [k, v] of Object.entries(respHeaders)) res.setHeader(k, v);

  if (upstream.body) {
    for await (const chunk of upstream.body) res.write(chunk);
  }
  res.end();
}

const server = createServer((req, res) => {
  baseHeaders(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);

  // --- API de télémétrie → collecteur --------------------------------------
  if (path.startsWith('/api/')) {
    void proxyApi(req, res);
    return;
  }

  // --- Contenu DASH (segments immuables → cache long ; MPD → revalidation) --
  if (path.startsWith('/content/')) {
    const rel = normalize(path.replace(/^\/content\//, '')).replace(/^(\.\.[/\\])+/, '');
    const filePath = join(ROOT, 'content', rel);
    if (!filePath.startsWith(join(ROOT, 'content')) || !existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('introuvable'); return;
    }
    serveFile(req, res, filePath, path.endsWith('.mpd')
      ? { 'Cache-Control': 'no-cache' }
      : { 'Cache-Control': 'public, max-age=31536000, immutable' });
    return;
  }

  // --- Application PWA (client/dist, montée sous /app/) ----------------------
  const appPath = path === '/' ? '/app/index.html' : path;
  if (appPath.startsWith('/app/')) {
    const rel = normalize(appPath.replace(/^\/app\//, '')).replace(/^(\.\.[/\\])+/, '');
    let filePath = join(ROOT, 'client', 'dist', rel);
    if (!filePath.startsWith(join(ROOT, 'client', 'dist'))) { res.writeHead(403); res.end(); return; }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) filePath = join(ROOT, 'client', 'dist', 'index.html');
    serveFile(req, res, filePath, { 'Cache-Control': 'no-cache' });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('404');
});

server.listen(PORT, () => {
  console.log(`[serve] HTTP/1.1 de secours sur http://localhost:${PORT}`);
  console.log(`[serve] lecteur    : http://localhost:${PORT}/app/`);
  console.log(`[serve] dashboard  : http://localhost:${PORT}/app/dashboard.html`);
  console.log('[serve] NB : nginx (Docker) reste nécessaire pour HTTP/2 + HTTP/3 (TLS 1.3).');
});
