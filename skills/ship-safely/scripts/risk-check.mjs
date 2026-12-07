#!/usr/bin/env node
// Risk check for ship-safely: decides whether a change should go out as a canary or in full.
// Usage: node risk-check.mjs --base <ref> [--project <dir>]
import { existsSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, ConfigError, DEFAULTS } from './lib/config.mjs';
import { loadRecipe } from './lib/recipes.mjs';

const norm = (p) => String(p).replace(/\\/g, '/');

/** Minimal minimatch-style glob: `**` crosses folders, `*` and `?` stay inside one folder. */
export function globToRegExp(glob) {
  const g = norm(glob);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

const matchesAny = (globs, p) => (globs ?? []).some((g) => globToRegExp(g).test(p));

const NEW_ROUTE = [
  '**/routes/**', 'routes/**', '**/pages/**', 'pages/**', '**/route.{js,ts,jsx,tsx,mjs}', '**/page.*', 'page.*',
].flatMap((g) => {
  const m = g.match(/^(.*)\{(.*)\}(.*)$/);
  return m ? m[2].split(',').map((x) => m[1] + x + m[3]) : [g];
});

// Test files are never a new route or page, even when named like one (test/page.test.mjs).
const TEST_FILE = ['**/test/**', 'test/**', '**/tests/**', 'tests/**', '**/__tests__/**', '__tests__/**', '**/*.test.*', '*.test.*', '**/*.spec.*', '*.spec.*'];

function majorOf(v) {
  const m = typeof v === 'string' ? v.match(/^[\s^~>=<v]*(\d+)\./) ?? v.match(/^[\s^~>=<v]*(\d+)$/) : null;
  return m ? Number(m[1]) : null;
}

/** Dependencies (and devDependencies) whose first numeric version component went up. */
export function majorBumps(before, after) {
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return [];
  const pick = (pkg) => ({ ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) });
  const b = pick(before);
  const a = pick(after);
  const out = [];
  for (const name of Object.keys(a)) {
    if (!(name in b)) continue;
    const from = majorOf(b[name]);
    const to = majorOf(a[name]);
    if (from !== null && to !== null && to > from) out.push({ name, from: b[name], to: a[name] });
  }
  return out;
}

function canaryAdvice(config, recipe) {
  const method = config?.canary?.method ?? recipe?.canary?.method ?? null;
  if (!method || method === 'none') {
    return { available: false, method: null, note: 'No canary method is available for this app, so the change goes out in full.' };
  }
  let note = `Canary method: ${method}.`;
  if (method === 'native' && recipe?.canary?.planRequired) {
    note = `The native canary needs the host's plan: ${recipe.canary.planRequired} I cannot see which plan you are on; if you don't have it, the feature-flag canary works instead.`;
  }
  return { available: true, method, note };
}

export function assessRisk({ files, config, recipe, deps = [] }) {
  const cfg = config ?? DEFAULTS;
  const list = (files ?? []).map((x) => ({ ...x, path: norm(x.path) }));
  const high = [];
  const medium = [];

  for (const x of list) {
    if (matchesAny(cfg.risk?.highPaths, x.path)) high.push(`${x.path} is in a high-risk area (matches your highPaths).`);
  }
  for (const d of deps) high.push(`Major version bump: ${d.name} ${d.from} to ${d.to}.`);
  const folders = new Set(list.map((x) => (x.path.includes('/') ? x.path.split('/')[0] : '.')));
  if (list.length > 20 && folders.size > 3) {
    high.push(`${list.length} files changed across ${folders.size} top-level folders.`);
  }

  for (const x of list) {
    if (matchesAny(cfg.risk?.mediumPaths, x.path)) medium.push(`${x.path} is in a medium-risk area (matches your mediumPaths).`);
    else if (x.removed === 0 && x.added > 0 && matchesAny(NEW_ROUTE, x.path) && !matchesAny(TEST_FILE, x.path)) medium.push(`${x.path} looks like a new route or page.`);
  }

  const level = high.length ? 'high' : medium.length ? 'medium' : 'low';
  const reasons = [...high, ...medium];
  const canary = canaryAdvice(cfg, recipe);
  if (level !== 'low' && !canary.available) reasons.push('No canary method is available, so a full release is recommended.');
  if (level === 'low') reasons.push('Nothing risky found in this change.');
  const recommended = level !== 'low' && canary.available ? 'canary' : 'full';
  return { level, reasons, recommended, canary };
}

// ---- CLI -------------------------------------------------------------------------------------

const SAFE_REF = /^[A-Za-z0-9_./@{}~^][A-Za-z0-9_./@{}~^-]*$/;

function parseArgs(argv) {
  const opts = { project: process.cwd(), base: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--project') opts.project = argv[++i];
    else if (a.startsWith('--project=')) opts.project = a.slice(10);
    else throw new Error(`unknown argument ${a}`);
  }
  if (typeof opts.base !== 'string' || !opts.base) throw new Error('--base <ref> is required');
  if (opts.base.startsWith('-') || !SAFE_REF.test(opts.base)) throw new Error(`--base is not a plausible git ref: ${opts.base}`);
  if (typeof opts.project !== 'string' || !opts.project) throw new Error('--project needs a directory');
  return opts;
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

function parseNumstat(text) {
  return text.split('\n').filter(Boolean).map((line) => {
    const [a, r, ...p] = line.split('\t');
    return { path: p.join('\t'), added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r) };
  });
}

function readJson(text) {
  try { return JSON.parse(text); } catch { return null; }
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
  const fail = (msg) => { process.stderr.write(`risk-check: ${msg}\n`); process.exit(2); };
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { fail(`${e.message}\nusage: risk-check.mjs --base <ref> [--project <dir>]`); }
  const dir = path.resolve(opts.project);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`directory not found: ${dir}`);
  try {
    const configPath = path.join(dir, 'ship-safely.json');
    const config = existsSync(configPath) ? loadConfig(configPath) : structuredClone(DEFAULTS);
    const recipe = loadRecipe(config.host ?? 'generic');
    const files = parseNumstat(git(dir, ['diff', '--numstat', '--no-renames', `${opts.base}...HEAD`, '--']));
    let before = null;
    try { before = readJson(git(dir, ['show', `${opts.base}:./package.json`])); } catch { /* no package.json on the base side */ }
    let after = null;
    const pkgPath = path.join(dir, 'package.json');
    if (existsSync(pkgPath)) after = readJson(readFileSync(pkgPath, 'utf8'));
    process.stdout.write(JSON.stringify(assessRisk({ files, config, recipe, deps: majorBumps(before, after) }), null, 2) + '\n');
  } catch (e) {
    if (e instanceof ConfigError) fail(e.problems.join('\n'));
    fail((e.stderr ? String(e.stderr).trim() : '') || e.message);
  }
}
