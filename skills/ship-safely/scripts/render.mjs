#!/usr/bin/env node
// Template renderer: turns templates + ship-safely.json + a host recipe into files in the user's repo.
// Unknown values become loud __FILL_ME__<path>__ markers so a half-set-up pipeline fails visibly.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig, ConfigError } from './lib/config.mjs';
import { loadRecipe } from './lib/recipes.mjs';

const DEFAULT_TEMPLATES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const PATH_RE = '[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)*';
// `(?<!\$)` keeps GitHub Actions expressions such as ${{secrets.X}} out of reach.
const TOKEN_RE = new RegExp(`(?<!\\$)\\{\\{#if\\s+(${PATH_RE})\\s*\\}\\}|(?<!\\$)\\{\\{/if\\}\\}`, 'g');
const PLACEHOLDER_RE = new RegExp(`(?<!\\$)\\{\\{(${PATH_RE})\\}\\}`, 'g');
const MARKER_RE = /__FILL_ME__([A-Za-z][A-Za-z0-9_.]*?)__/g;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

function lookup(values, dotted) {
  let cur = values;
  for (const key of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

const truthy = (v) => !(v === null || v === undefined || v === false || v === 0 || v === '' || (Array.isArray(v) && v.length === 0));

/** Resolve {{#if}} blocks. A tag alone on its line takes the whole line (and its newline) with it. */
function resolveBlocks(text, values) {
  const tokens = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    let start = m.index;
    let end = m.index + m[0].length;
    const ls = text.lastIndexOf('\n', start - 1) + 1;
    const nl = text.indexOf('\n', end);
    const le = nl === -1 ? text.length : nl;
    if (/^[ \t]*$/.test(text.slice(ls, start)) && /^[ \t\r]*$/.test(text.slice(end, le))) {
      start = ls;
      end = nl === -1 ? text.length : nl + 1;
    }
    tokens.push({ open: m[1] !== undefined, path: m[1], start, end, at: m.index });
  }
  let out = '';
  let pos = 0;
  let open = null;
  for (const t of tokens) {
    if (t.open) {
      if (open) throw new Error(`Nested {{#if}} is not supported (line ${lineOf(text, t.at)}, inside the block opened on line ${lineOf(text, open.at)}).`);
      out += text.slice(pos, t.start);
      open = t;
    } else {
      if (!open) throw new Error(`{{/if}} without a matching {{#if}} (line ${lineOf(text, t.at)}).`);
      if (truthy(lookup(values, open.path))) out += text.slice(open.end, t.start);
      open = null;
    }
    pos = t.end;
  }
  if (open) throw new Error(`{{#if ${open.path}}} is never closed (line ${lineOf(text, open.at)}).`);
  return out + text.slice(pos);
}

function assertWellFormed(text) {
  for (const m of text.matchAll(/(?<!\$)\{\{/g)) {
    const probe = (re) => { const r = new RegExp(re.source, 'y'); r.lastIndex = m.index; return r.test(text); };
    if (probe(TOKEN_RE) || probe(PLACEHOLDER_RE)) continue;
    const close = text.indexOf('}}', m.index);
    const nl = text.indexOf('\n', m.index);
    const lineEnd = nl === -1 ? text.length : nl;
    const end = close !== -1 && close < lineEnd ? close + 2 : Math.min(m.index + 24, lineEnd);
    throw new Error(`Malformed template token ${JSON.stringify(text.slice(m.index, end))} on line ${lineOf(text, m.index)} (placeholders are {{dotted.path}} with no spaces; blocks are {{#if path}} and {{/if}}).`);
  }
}

export function renderTemplate(text, values) {
  assertWellFormed(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const unfilled = new Set();
  const body = resolveBlocks(text, values);
  const output = body.replace(PLACEHOLDER_RE, (match, dotted, offset) => {
    const v = lookup(values, dotted);
    if (v === null || v === undefined) {
      unfilled.add(dotted);
      return `__FILL_ME__${dotted}__`;
    }
    if (typeof v === 'object' && !Array.isArray(v)) {
      throw new Error(`{{${dotted}}} is an object, not a value; use a path to one of its fields.`);
    }
    const s = Array.isArray(v) ? v.join(',') : String(v);
    if (!/[\r\n]/.test(s)) return s;
    const lines = s.replace(/\r\n/g, '\n').split('\n');
    const ls = body.lastIndexOf('\n', offset - 1) + 1;
    const before = body.slice(ls, offset);
    if (!/^[ \t]*$/.test(before)) {
      throw new Error(`{{${dotted}}} has a multi-line value but is not the first thing on its line (line ${lineOf(body, offset)}); put the placeholder on a line of its own so every line can be indented.`);
    }
    const indent = before;
    return lines.map((l, i) => (i === 0 || l === '' ? l : indent + l)).join(eol);
  });
  return { output, unfilled: [...unfilled].sort() };
}

export function mergeValues(config, recipe) {
  const values = clone(config);
  values.app ??= {};
  values.github ??= {};
  values.app.web = values.app.kind === 'web' || values.app.kind === 'server';
  values.app.mobile = values.app.kind === 'mobile-ota' || values.app.kind === 'mobile-store';
  values.github.public = values.github.visibility === 'public';
  const renderRecipeString = (s) => (typeof s === 'string' ? renderTemplate(s, values).output : null);
  values.commands ??= {};
  for (const [key, cmd] of Object.entries(recipe.commands ?? {})) {
    values.commands[key] = values.commands[key] ?? renderRecipeString(cmd);
  }
  values.recipe = {
    id: recipe.id,
    cliInstall: renderRecipeString(recipe.cliInstall),
    canaryMethod: config.canary?.method ?? recipe.canary?.method ?? null,
    secrets: clone(recipe.secrets ?? []),
    buildsInDeploy: recipe.buildsInDeploy === true,
    deploysFromGit: recipe.deploysFromGit === true,
  };
  addTemplateSwitches(values, config);
  return values;
}

/**
 * Derived values the workflow templates need. The template language has no "else", no nesting
 * and no "and", so each combination a template branches on is computed here.
 */
function addTemplateSwitches(values, config) {
  values.github.private = !values.github.public;
  // "web" = anything that is not a mobile app. A kind that is not set yet counts as web so the
  // web checks render (with FILL_ME markers that check-filled stops on) instead of silently vanishing.
  const web = !values.app.mobile;
  const stress = values.stress?.enabled === true && web;
  const method = values.recipe.canaryMethod;
  const nativeCanary = (method === 'native' || method === 'ota') && typeof values.commands.canary === 'string';
  // A recipe command that uses $GITHUB_TOKEN pushes or pulls images on ghcr.io (docker-vps).
  const usesToken = Object.values(values.commands).some((c) => typeof c === 'string' && /\$\{?GITHUB_TOKEN\b/.test(c));
  // Pull request checks (qa, stress) always test the app started on the runner: they get no
  // deploy secrets, so a branch push can never reach a host token.
  values.when = {
    web,
    stress,
    noStress: !stress,
    canaryNative: method === 'native',
    canaryFlag: method === 'flag',
    canaryOta: method === 'ota',
    canaryNone: method === 'none',
    packages: usesToken,
    // What the recipe's native or over-the-air canary command needs on top of PERCENT:
    // the id the first step printed (Vercel CANARY_DEPLOYMENT, EAS CANARY_GROUP) on later steps,
    // or an earlier release to split traffic with (Cloudflare PREVIOUS_SHA).
    canaryNeedsId: nativeCanary && /\bCANARY_(DEPLOYMENT|GROUP)\b/.test(values.commands.canary),
    canaryNeedsPrevious: nativeCanary && /\bPREVIOUS_SHA\b/.test(values.commands.canary),
  };
  // Steps every deploy job runs; an empty value means "nothing to do", never "to fill in".
  values.run = {
    build: values.commands.build ?? 'echo "No build command is set in ship-safely.json (commands.build); skipping the build."',
    cliInstall: values.recipe.cliInstall ?? 'echo "This host needs no command-line tool."',
  };
  // Where the project is built: a separate job with no secrets (prebuilt), or the deploy job itself
  // when the host's deploy command must build with the token present.
  values.when.buildsInDeploy = values.recipe.buildsInDeploy === true;
  values.when.prebuilt = !values.when.buildsInDeploy;
  // deploy-production builds what its automatic rollback would put back before production
  // changes, unless the host rebuilds that release from git (Render's deploy hook).
  values.when.deploysFromGit = values.recipe.deploysFromGit === true;
  values.when.rollbackBuild = values.when.prebuilt && !values.when.deploysFromGit;
  // The env blocks for deploy steps: every secret the recipe (and the config) names, plus the
  // workflow token when a command needs it. Names only; GitHub fills in the values. Host CLIs read
  // some tokens by themselves, so each environment's steps get only the names meant for it: a
  // *_STAGING name never reaches a production step, a *_PRODUCTION name never a staging step.
  const names = [...values.recipe.secrets, ...(Array.isArray(config.secrets) ? config.secrets : [])];
  if (usesToken) names.push('GITHUB_TOKEN');
  const valid = [...new Set(names)].filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  const envBlock = (skip) => valid.filter((n) => !n.endsWith(skip)).map((n) => `${n}: \${{ secrets.${n} }}`).join('\n');
  values.recipe.secretsEnvStaging = envBlock('_PRODUCTION');
  values.recipe.secretsEnvProduction = envBlock('_STAGING');
}

function walk(dir, rel = '') {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...walk(full, r));
    else out.push(r);
  }
  return out;
}

const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

/** Refuse to write through a symlink/junction anywhere between projectDir and the target. */
function assertSafeTarget(projectDir, dest) {
  let cur = projectDir;
  let deepest = projectDir;
  for (const part of dest.split('/')) {
    cur = path.join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { break; }
    if (st.isSymbolicLink()) throw new Error(`Refusing to write ${dest}: ${path.relative(projectDir, cur).split(path.sep).join('/')} is a symlink or junction.`);
    deepest = cur;
  }
  const realRoot = norm(realpathSync(projectDir));
  const realDeep = norm(realpathSync(deepest));
  if (realDeep !== realRoot && !realDeep.startsWith(realRoot + path.sep)) {
    throw new Error(`Refusing to write ${dest}: it resolves outside the project.`);
  }
}

function listTemplates(templatesDir, starterTests) {
  const jobs = [];
  const sub = (name) => {
    const d = path.join(templatesDir, name);
    return existsSync(d) && statSync(d).isDirectory() ? d : null;
  };
  const wf = sub('workflows');
  if (wf) for (const f of walk(wf)) if (f.endsWith('.yml') && !f.includes('/')) jobs.push({ src: path.join(wf, f), dest: `.github/workflows/${f}`, owned: true });
  const ci = sub('ci-scripts');
  if (ci) for (const f of walk(ci)) if (f.endsWith('.mjs') && !f.includes('/')) jobs.push({ src: path.join(ci, f), dest: `.github/ship-safely/${f}`, owned: true });
  const dependabot = path.join(templatesDir, 'dependabot.yml');
  // Not owned: a project may already have a dependabot.yml for other ecosystems; never overwrite it.
  if (existsSync(dependabot)) jobs.push({ src: dependabot, dest: '.github/dependabot.yml', owned: false });
  const rel = path.join(templatesDir, 'RELEASING.md');
  if (existsSync(rel)) jobs.push({ src: rel, dest: 'RELEASING.md', owned: true });
  const tests = sub('tests');
  if (starterTests && tests) for (const f of walk(tests)) jobs.push({ src: path.join(tests, f), dest: `tests/${f}`, owned: false });
  return jobs;
}

export function renderProject({ config, recipe, projectDir, starterTests, dryRun = false, templatesDir = DEFAULT_TEMPLATES_DIR }) {
  const values = mergeValues(config, recipe);
  const written = [];
  const skipped = [];
  const unfilled = new Set();
  for (const job of listTemplates(templatesDir, starterTests)) {
    const target = path.join(projectDir, ...job.dest.split('/'));
    if (!job.owned && existsSync(target)) {
      skipped.push(job.dest);
      continue;
    }
    assertSafeTarget(projectDir, job.dest);
    let r;
    try {
      r = renderTemplate(readFileSync(job.src, 'utf8'), values);
    } catch (e) {
      throw new Error(`${job.dest} (from ${path.basename(job.src)}): ${e.message}`);
    }
    for (const u of r.unfilled) unfilled.add(u);
    // Markers can also arrive inside a value (a recipe command that mentions an unset config key).
    for (const m of r.output.matchAll(MARKER_RE)) unfilled.add(m[1]);
    if (!dryRun) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, r.output);
    }
    written.push(job.dest);
  }
  return { written, unfilled: [...unfilled].sort(), skipped };
}

function parseArgs(argv) {
  const opts = { project: null, config: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--project' || a === '--config') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = v;
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.project) throw new Error('--project <dir> is required');
  return opts;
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
  const fail = (msg) => { process.stderr.write(`render: ${msg}\n`); process.exit(2); };
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { fail(`${e.message}\nusage: render.mjs --project <dir> [--config <path>] [--dry-run]`); }
  const projectDir = path.resolve(opts.project);
  if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) fail(`directory not found: ${projectDir}`);
  const configPath = path.resolve(opts.config ?? path.join(projectDir, 'ship-safely.json'));
  try {
    const config = loadConfig(configPath);
    const recipe = loadRecipe(config.host ?? 'generic');
    // Starter smoke and load tests are always offered (qa, stress and the staging checks need them);
    // renderProject never overwrites a file that is already there.
    const result = renderProject({ config, recipe, projectDir, starterTests: true, dryRun: opts.dryRun });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (e) {
    if (e instanceof ConfigError) fail(e.problems.join('\n'));
    fail(e.message);
  }
}
