// Setup du projet : installe les dépendances (racine, client, collector)
// et vérifie la présence des outils externes (FFmpeg, Docker).
import { spawnSync } from 'node:child_process';
import { resolveFFmpeg } from './ffmpeg-path.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function run(cmd, args, cwd) {
  console.log(`\n> ${cmd} ${args.join(' ')}${cwd ? ` (dans ${cwd})` : ''}`);
  const r = spawnSync(cmd, args, { cwd: cwd ?? ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`Échec : ${cmd} ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
}

console.log('=== 1/3 Installation des dépendances npm (racine, client, collector) ===');
run('npm', ['install']);
run('npm', ['install'], join(ROOT, 'client'));
run('npm', ['install'], join(ROOT, 'collector'));

console.log('\n=== 2/3 Vérification de FFmpeg ===');
const ff = resolveFFmpeg();
if (ff) {
  const v = spawnSync(ff.cmd, ['-version'], { encoding: 'utf8' });
  console.log(`FFmpeg OK : ${v.stdout.split('\n')[0]}`);
} else {
  console.log('FFmpeg absent → tentative d\'installation via winget (Gyan.FFmpeg)...');
  const r = spawnSync('winget', ['install', '--id=Gyan.FFmpeg', '-e', '--source', 'winget',
    '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'],
    { stdio: 'inherit', shell: true });
  console.log(r.status === 0
    ? 'FFmpeg installé (relance `npm run setup` ou un nouveau terminal pour que le PATH soit pris en compte).'
    : 'Échec de l\'installation winget — installe FFmpeg manuellement.');
}

console.log('\n=== 3/3 Docker (nginx HTTP/2+HTTP/3) ===');
const docker = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' });
if (docker.status === 0) {
  console.log(`Docker OK (daemon v${docker.stdout.trim()})`);
} else {
  console.log('Docker inaccessible — démarre Docker Desktop puis relance, ou utilise le serveur statique de secours (voir README).');
}

console.log('\nSetup terminé. Prochaines étapes :');
console.log('  npm run content   # génère le contenu DASH (FFmpeg)');
console.log('  npm run certs     # certificat TLS auto-signé');
console.log('  npm run build:client && npm run stack:up  # nginx (h1/h2/h3) + contenu');
console.log('  npm run dev       # développement client (Vite) + collector');
