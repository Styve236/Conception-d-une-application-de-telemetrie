// Résolution du binaire FFmpeg : PATH → installation WinGet (Windows) → erreur explicite.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** Recherche récursive limitée en profondeur d'un exécutable ffmpeg. */
function findBinary(dir, name, depth = 3) {
  if (depth < 0 || !existsSync(dir)) return null;
  let entries;
  try { entries = readdirSync(dir); } catch { return null; }
  for (const entry of entries) {
    const full = join(dir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isFile() && entry.toLowerCase() === name) return full;
    if (st.isDirectory() && findBinary(full, name, depth - 1)) return findBinary(full, name, depth - 1);
  }
  return null;
}

/**
 * Retourne { cmd, args } pour exécuter ffmpeg, ou null s'il est introuvable.
 * Ordre : PATH (where) → paquets WinGet (installés par `npm run setup`).
 */
export function resolveFFmpeg() {
  // 1) Dans le PATH
  const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (probe.status === 0) return { cmd: 'ffmpeg', args: [] };

  // 2) Paquets WinGet (chemin standard : %LOCALAPPDATA%\Microsoft\WinGet\Packages)
  if (process.platform === 'win32') {
    const pkgRoot = join(homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
    if (existsSync(pkgRoot)) {
      for (const dir of readdirSync(pkgRoot)) {
        const found = findBinary(join(pkgRoot, dir), 'ffmpeg.exe', 3);
        if (found) return { cmd: found, args: [] };
      }
    }
  }
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`.replace(/\\/g, '/') || process.argv[1]?.endsWith('ffmpeg-path.mjs')) {
  const r = resolveFFmpeg();
  if (!r) { console.error('FFmpeg introuvable. Lance `npm run setup` (installe via winget) ou `winget install Gyan.FFmpeg`.'); process.exit(1); }
  const v = spawnSync(r.cmd, ['-version'], { encoding: 'utf8' });
  console.log(r.cmd);
  console.log(v.stdout.split('\n')[0]);
}
