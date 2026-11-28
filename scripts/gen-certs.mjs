// Génération d'un certificat TLS auto-signé pour nginx.
// Le handshake TLS 1.3 (RFC 8446) est ensuite utilisé pour HTTP/2 (RFC 9113)
// et HTTP/3 (RFC 9114) sur QUIC (RFC 9000).
// Paquet "selfsigned" en pur JS : pas de dépendance à OpenSSL sous Windows.
//
// Usage :
//   node scripts/gen-certs.mjs                      → localhost (dév. local)
//   node scripts/gen-certs.mjs 132.145.34.10        → + IP publique (prod
//     variante A de DEPLOY.md : auto-signé, le navigateur demande une
//     confirmation « site non vérifié » la première fois)
//   node scripts/gen-certs.mjs video.duckdns.org    → + domaine
//
// Écrit DEUX couples (contenu identique) :
//   nginx/certs/server.crt + server.key        ← stack locale (nginx.conf)
//   nginx/certs/fullchain.pem + privkey.pem    ← stack prod (nginx.prod.conf)
import { generate } from 'selfsigned';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CERTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'nginx', 'certs');
mkdirSync(CERTS, { recursive: true });

// subjectAltName : localhost (IPv4 + IPv6) + arguments (IP ou DNS).
const extra = process.argv.slice(2).filter((a) => /^[a-z0-9.:-]+$/i.test(a));
const altNames = [
  { type: 2, value: 'localhost' },        // DNS
  { type: 7, ip: '127.0.0.1' },           // IP
  { type: 7, ip: '::1' },
];
for (const arg of extra) {
  altNames.push(/^\d+\.\d+\.\d+\.\d+$/.test(arg) ? { type: 7, ip: arg } : { type: 2, value: arg });
}

const pems = generate([{ name: 'commonName', value: extra[0] ?? 'localhost' }], {
  days: 825,
  keySize: 2048,
  algorithm: 'sha256',
  extensions: [
    { name: 'basicConstraints', cA: false },
    { name: 'subjectAltName', altNames },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
  ],
});

writeFileSync(join(CERTS, 'server.crt'), pems.cert);
writeFileSync(join(CERTS, 'server.key'), pems.private);
writeFileSync(join(CERTS, 'fullchain.pem'), pems.cert);
writeFileSync(join(CERTS, 'privkey.pem'), pems.private);
console.log(`Certificat écrit dans ${CERTS}`);
console.log(`SAN : ${altNames.map((a) => a.value ?? a.ip).join(', ')} (server.crt/key + fullchain.pem/privkey.pem)`);
