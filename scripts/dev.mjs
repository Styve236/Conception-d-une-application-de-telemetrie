// Mode développement : lance le collecteur de télémétrie (port 3001)
// et le serveur Vite du client (port 5173). Ctrl+C arrête les deux.
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const procs = [
  spawn(process.execPath, ['server.mjs'], { cwd: join(ROOT, 'collector'), stdio: 'inherit' }),
  spawn('npm', ['run', 'dev'], { cwd: join(ROOT, 'client'), stdio: 'inherit', shell: process.platform === 'win32' }),
];

function shutdown() {
  for (const p of procs) { try { p.kill(); } catch { /* déjà mort */ } }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
for (const p of procs) p.on('exit', (code) => { if (code !== 0 && code !== null) shutdown(); });

console.log('Collecteur   : http://localhost:3001/api/v1/sessions');
console.log('Client (dev) : http://localhost:5173  (le contenu est servi par nginx sur :8080/:8443)');
