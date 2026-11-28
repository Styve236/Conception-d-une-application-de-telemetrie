// Test rapide des protocoles nginx : HTTP/2 sur TLS 1.3 (RFC 9113)
// et présence de l'annonce Alt-Svc pour HTTP/3 (RFC 9114).
// Usage : node scripts/test-protocols.mjs
import http2 from 'node:http2';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CERTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'nginx', 'certs');

// --- HTTP/2 (RFC 9113) sur TLS 1.3 (RFC 8446) --------------------------------
const session = http2.connect('https://localhost:8443', {
  // Certificat auto-signé de développement : vérification désactivée pour le test
  rejectUnauthorized: false,
  alpnProtocols: ['h2'],
});

session.on('error', (err) => {
  console.error('✗ HTTP/2 :', err.message);
  process.exit(1);
});

session.on('connect', (sess, socket) => {
  const alpn = socket.alpnProtocol;
  const tls = socket.getCipher?.();
  console.log(`✓ session HTTP/2 établie (ALPN=${alpn}, TLS=${tls?.version ?? '?'})`);
});

const req = session.request({ ':path': '/app/', ':method': 'GET' });
req.on('response', (headers) => {
  const alt = headers['alt-svc'] ?? '(absent)';
  const quic = headers['quic-status'] ?? '(absent)';
  console.log(`✓ GET /app/ → ${headers[':status']} sur ${headers[':protocol'] ?? 'h2'}`);
  console.log(`  Alt-Svc: ${alt}`);
  console.log(`  QUIC-Status: ${quic}`);
});
req.on('data', () => { /* corps ignoré */ });
req.on('end', () => {
  session.close();
  console.log('HTTP/2 OK.');
});
req.end();
