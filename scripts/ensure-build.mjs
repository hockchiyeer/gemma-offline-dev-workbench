// Runs before `npm start`: rebuilds dist/ when it is missing or older than the sources, so the server
// never serves a stale bundle (the usual cause of "I updated the code but the app looks the same").
// `node scripts/ensure-build.mjs --check` only reports and exits 1 when a rebuild is needed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = ['src', 'public', 'index.html', 'vite.config.ts', 'package.json', 'tsconfig.json'];

function newestMtime(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const name of fs.readdirSync(p)) newest = Math.max(newest, newestMtime(path.join(p, name)));
  return newest;
}

export function buildIsStale(rootDir = root) {
  let built = 0;
  try {
    built = fs.statSync(path.join(rootDir, 'dist', 'index.html')).mtimeMs;
  } catch {
    return true;
  }
  return SOURCES.some((s) => newestMtime(path.join(rootDir, s)) > built);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stale = buildIsStale();
  if (process.argv.includes('--check')) {
    console.log(stale ? 'dist/ is out of date.' : 'dist/ is up to date.');
    process.exit(stale ? 1 : 0);
  }
  if (stale) {
    console.log('Sources changed since the last build: running "npm run build" first...');
    const r = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
}
