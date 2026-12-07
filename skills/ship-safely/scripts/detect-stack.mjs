#!/usr/bin/env node
// Read-only stack detection for ship-safely Setup mode.
// Usage: node detect-stack.mjs [projectDir]   (default: current directory)
import { existsSync, readFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.expo']);
const MAX_DEPTH = 4; // directory levels below the project root that are scanned

function walk(root) {
  const files = []; // relative paths, '/' separated
  const dirs = [];
  const go = (rel, depth) => {
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        dirs.push(r);
        if (depth < MAX_DEPTH) go(r, depth + 1);
      } else {
        files.push(r);
      }
    }
  };
  go('', 1);
  return { files, dirs };
}

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
function readText(p) {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

const HOST_SIGNALS = [
  ['netlify', (f) => f.has('netlify.toml')],
  ['vercel', (f, d) => f.has('vercel.json') || d.has('.vercel')],
  ['cloudflare', (f) => ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'].some((n) => f.has(n))],
  ['fly', (f) => f.has('fly.toml')],
  ['render', (f) => f.has('render.yaml')],
  ['railway', (f) => f.has('railway.json') || f.has('railway.toml')],
  ['expo-eas', (f) => f.has('eas.json')],
];

export function detectStack(projectDir) {
  const root = resolve(projectDir);
  const { files, dirs } = walk(root);
  const top = new Set(files.filter((f) => !f.includes('/')));
  const topDirs = new Set(dirs.filter((d) => !d.includes('/')));
  // .vercel/ is a dot dir with only a placeholder; walk() lists it like any other dir.

  // hosts
  const hosts = HOST_SIGNALS.filter(([, test]) => test(top, topDirs)).map(([n]) => n);
  if (hosts.length === 0 && (top.has('Dockerfile') || [...top].some((f) => /^compose\.ya?ml$/.test(f)))) {
    hosts.push('docker-vps');
  }

  // manifests
  const pkg = readJson(join(root, 'package.json'));
  const pyproject = readText(join(root, 'pyproject.toml'));
  const manifests = files.filter((f) => /(^|\/)(package\.json|pyproject\.toml)$/.test(f));
  const below = manifests.filter((f) => f.includes('/'));
  const multipleApps = below.length > 1;

  const hasNode = manifests.some((f) => f.endsWith('package.json'));
  const hasPy = manifests.some((f) => f.endsWith('pyproject.toml')) ||
    files.some((f) => /(^|\/)(requirements\.txt|Pipfile)$/.test(f));
  const language = hasNode ? 'node' : hasPy ? 'python' : 'other';

  // package manager (from lockfiles at the root)
  let packageManager = null;
  if (top.has('pnpm-lock.yaml')) packageManager = 'pnpm';
  else if (top.has('yarn.lock')) packageManager = 'yarn';
  else if (top.has('bun.lockb') || top.has('bun.lock')) packageManager = 'bun';
  else if (top.has('package-lock.json') || top.has('npm-shrinkwrap.json')) packageManager = 'npm';
  else if (top.has('poetry.lock')) packageManager = 'poetry';
  else if (top.has('requirements.txt') || top.has('Pipfile.lock')) packageManager = 'pip';

  // test tools
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const testTools = [];
  const has = (n) => Object.prototype.hasOwnProperty.call(deps, n);
  const anyTop = (re) => [...top].some((f) => re.test(f));
  if (has('jest') || anyTop(/^jest\.config\./)) testTools.push('jest');
  if (has('vitest') || anyTop(/^vitest\.config\./)) testTools.push('vitest');
  if (has('@playwright/test') || anyTop(/^playwright\.config\./)) testTools.push('playwright');
  if (has('mocha')) testTools.push('mocha');
  if (top.has('pytest.ini') || top.has('conftest.py') || /\[tool\.pytest/.test(pyproject)) testTools.push('pytest');

  const hasTests = files.some((f) => {
    const name = f.slice(f.lastIndexOf('/') + 1);
    return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /^test_.*\.py$/.test(name) || /_test\.py$/.test(name);
  });

  // database
  const dirSet = new Set(dirs);
  const fileSet = new Set(files);
  let kind = null;
  if (dirSet.has('supabase') || has('@supabase/supabase-js')) kind = 'supabase';
  else if (fileSet.has('prisma/schema.prisma')) kind = 'prisma';
  else if (anyTop(/^drizzle\.config\./)) kind = 'drizzle';
  else if (top.has('firebase.json')) kind = 'firebase';
  else if (has('pg') || has('postgres')) kind = 'postgres';
  const migrations =
    dirSet.has('supabase/migrations') ||
    dirSet.has('prisma/migrations') ||
    dirSet.has('migrations') ||
    files.some((f) => /^drizzle\/.*\.sql$/.test(f));

  const mobile = {
    expo: has('expo'),
    eas: top.has('eas.json'),
  };

  const existingWorkflows = files
    .filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))
    .map((f) => f.slice(f.lastIndexOf('/') + 1))
    .sort();

  return {
    hosts,
    host: hosts.length === 1 ? hosts[0] : null,
    ambiguous: hosts.length > 1 || multipleApps,
    packageManager,
    language,
    testTools,
    hasTests,
    database: { kind, migrations },
    mobile,
    existingWorkflows,
    multipleApps,
  };
}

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
  const dir = resolve(process.argv[2] || process.cwd());
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stderr.write(`detect-stack: directory not found: ${dir}\n`);
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(detectStack(dir), null, 2) + '\n');
}
