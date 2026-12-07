// Copies the static site into dist/. No dependencies, so the build is the same everywhere.
// On CI it also records the commit being built in src/build-info.mjs, which the health function
// imports: a prebuilt deploy (netlify deploy --no-build) has no commit variable when it runs.
// Locally the tracked default is left alone, so a build never leaves a changed tracked file.
import { cpSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function builtCommit(run = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) {
  let sha = '';
  try {
    sha = String(run()).trim();
  } catch {
    // Not a git checkout (or no git): the commit stays unknown.
  }
  return /^[0-9a-f]{40}$/.test(sha) ? sha : '';
}

export function buildInfo(commit) {
  return `// Written by scripts/build.mjs on CI: the commit this build was made from.\nexport const commit = ${JSON.stringify(commit)};\n`;
}

// Only when run as the build (npm run build), not when the tests import the helpers above.
// Real paths, compared without case on Windows, so a symlinked folder or a differently cased
// drive letter still counts as running this file.
function isMain() {
  if (!process.argv[1]) return false;
  try {
    let a = realpathSync(process.argv[1]);
    let b = realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') { a = a.toLowerCase(); b = b.toLowerCase(); }
    return a === b;
  } catch { return false; }
}

if (isMain()) {
  rmSync('dist', { recursive: true, force: true });
  cpSync('src', 'dist', { recursive: true, filter: (p) => !p.endsWith('.mjs') });
  if (process.env.CI === 'true') {
    const commit = builtCommit();
    writeFileSync('src/build-info.mjs', buildInfo(commit));
    console.log(commit ? `recorded commit ${commit} for /api/health` : 'no commit known; /api/health leaves it out');
  }
  console.log('built dist/');
}
