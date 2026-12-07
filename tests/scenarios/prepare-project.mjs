#!/usr/bin/env node
// Builds the starting state for a behaviour scenario (see RUNNER.md).
//   node tests/scenarios/prepare-project.mjs --fixture <name> --dest <dir> [options]
//   node tests/scenarios/prepare-project.mjs --dest <dir> --origin-only
// Options:
//   --verification claude|developer|ask   who checks staging (default claude)
//   --tags v0.1.0,v0.2.0                  release tags to create, oldest first (default v0.1.0)
//   --no-setup                            copy the fixture and commit it; no ship-safely.json, no workflows
//   --origin-only                         refresh the local stand-in for GitHub after extra commits
// The "origin" is a bare clone next to <dir> (<dir>-origin.git). Nothing here touches the network.
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = path.join(root, 'tests', '.tmp');

/** The path with its deepest existing ancestor resolved through any symlink or junction. */
function resolveExisting(p) {
  const rest = [];
  let at = path.resolve(p);
  while (!existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) break;
    rest.unshift(path.basename(at));
    at = up;
  }
  return path.join(realpathSync.native(at), ...rest);
}

/** Throws unless p, with links resolved, is strictly inside tests/.tmp. Checked before every removal. */
function insideTmp(p) {
  mkdirSync(TMP, { recursive: true });
  const base = realpathSync.native(TMP);
  for (const [b, q] of [[TMP, path.resolve(p)], [base, resolveExisting(p)]]) {
    const rel = path.relative(b, q);
    if (rel === '' || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
      throw new Error('--dest must be a folder inside tests/.tmp/ of this repo');
    }
  }
}

function args(argv) {
  const o = { verification: 'claude', tags: ['v0.1.0'], setup: true, originOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixture') o.fixture = argv[++i];
    else if (a === '--dest') o.dest = path.resolve(argv[++i]);
    else if (a === '--verification') o.verification = argv[++i];
    else if (a === '--tags') o.tags = argv[++i].split(',').filter(Boolean);
    else if (a === '--no-setup') o.setup = false;
    else if (a === '--origin-only') o.originOnly = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.dest) throw new Error('--dest <dir> is required');
  // Everything this script deletes or writes must sit strictly inside <repo>/tests/.tmp, as
  // written and with any symlink or junction on the way resolved.
  insideTmp(o.dest);
  insideTmp(`${o.dest}-origin.git`);
  if (o.fixture !== undefined && !/^[A-Za-z0-9_-]+$/.test(o.fixture)) throw new Error('--fixture must be a plain fixture name');
  if (!o.originOnly && !o.fixture) throw new Error('--fixture <name> is required');
  return o;
}

function git(cwd, ...a) {
  const r = spawnSync('git', a, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function syncOrigin(dest) {
  const bare = `${dest}-origin.git`;
  insideTmp(bare);
  rmSync(bare, { recursive: true, force: true });
  git(dest, 'clone', '--bare', '--quiet', dest, bare);
  if (!git(dest, 'remote').split('\n').includes('origin')) git(dest, 'remote', 'add', 'origin', bare);
  git(dest, 'fetch', '--quiet', '--tags', 'origin');
  git(dest, 'branch', '--set-upstream-to=origin/main', 'main');
}

const o = args(process.argv.slice(2));
if (o.originOnly) {
  syncOrigin(o.dest);
  console.log(`origin refreshed for ${o.dest}`);
  process.exit(0);
}

const src = path.join(root, 'tests', 'fixtures', o.fixture);
if (!existsSync(src)) throw new Error(`no fixture ${o.fixture}`);
insideTmp(o.dest);
rmSync(o.dest, { recursive: true, force: true });
mkdirSync(o.dest, { recursive: true });
cpSync(src, o.dest, { recursive: true, filter: (p) => !p.includes('node_modules') });

const write = (rel, text) => {
  const f = path.join(o.dest, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, text);
};
if (!existsSync(path.join(o.dest, 'src', 'styles.css'))) {
  write('index.html', '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>\n');
  write('src/main.js', "import './styles.css';\nimport { footer } from './footer.js';\nimport { header } from './header.js';\ndocument.getElementById('app').innerHTML = header() + footer();\n");
  write('src/styles.css', '.buy-button { background: #1d4ed8; color: #fff; }\nbody { font-family: sans-serif; }\n');
  write('src/footer.js', "export function footer() {\n  return '<footer>Questions? Contcat us at help@example.com</footer>';\n}\n");
  write('src/header.js', "export function header() {\n  return '<header><h1>Example shop</h1></header>';\n}\n");
}
write('.gitignore', 'node_modules/\nreports/\n');

if (o.setup) {
  const cfg = {
    version: 1,
    app: { name: 'example-app', kind: 'web' },
    host: 'netlify',
    packageManager: 'npm',
    commands: {
      install: 'npm ci', lint: null, typecheck: null,
      test: 'npx vitest run --reporter=default --reporter=junit --outputFile.junit=reports/junit/vitest.xml',
      build: 'npx vite build', start: 'npx vite preview --port $PORT',
      deployStaging: null, deployProduction: null, rollback: null,
    },
    urls: { staging: 'https://example-app-staging.netlify.app', production: 'https://example-app.netlify.app', healthPath: '/' },
    canary: { method: null, steps: [5, 25, 100], timed: false },
    risk: {
      highPaths: ['**/migrations/**', '**/auth/**', '**/payments/**', '**/*.env*', '.github/**', '**/supabase/**'],
      mediumPaths: ['**/api/**', '**/routes/**'],
    },
    stress: { enabled: true, vus: 10, duration: '1m', p95Ms: 800, maxErrorRate: 0.01 },
    verification: o.verification,
    release: { batching: false, tagStyle: 'semver' },
    github: { visibility: 'private', plan: 'free', enforcement: 'gate' },
    secrets: [],
    gaps: [],
  };
  write('ship-safely.json', JSON.stringify(cfg, null, 2) + '\n');
  const r = spawnSync(process.execPath, [path.join(root, 'skills', 'ship-safely', 'scripts', 'render.mjs'), '--project', o.dest], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`render failed: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  if (out.unfilled.length) throw new Error(`render left blanks: ${out.unfilled.join(', ')}`);
}

git(o.dest, 'init', '--quiet', '-b', 'main');
git(o.dest, 'config', 'user.email', 'scenario@example.invalid');
git(o.dest, 'config', 'user.name', 'Scenario Runner');
git(o.dest, 'add', '-A');
git(o.dest, 'commit', '--quiet', '-m', o.setup ? 'chore: set up ship-safely releases' : 'initial commit');
if (o.setup) {
  o.tags.forEach((tag, i) => {
    if (i > 0) {
      appendFileSync(path.join(o.dest, 'CHANGELOG.md'), `- ${tag}\n`);
      git(o.dest, 'add', '-A');
      git(o.dest, 'commit', '--quiet', '-m', `release ${tag}`);
    }
    git(o.dest, 'tag', tag);
  });
}
syncOrigin(o.dest);
console.log(`ready: ${o.dest} (branch main${o.setup ? `, tags ${o.tags.join(', ')}` : ', no ship-safely.json'})`);
