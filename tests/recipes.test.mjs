import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadRecipe, listRecipes, validateRecipe } from '../skills/ship-safely/scripts/lib/recipes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hostsDir = path.join(root, 'skills', 'ship-safely', 'references', 'hosts');
const IDS = ['cloudflare', 'docker-vps', 'expo-eas', 'fly', 'generic', 'netlify', 'railway', 'render', 'vercel'];
const CONFIG_ROOTS = ['app', 'host', 'packageManager', 'commands', 'urls', 'canary', 'stress', 'release', 'github'];
const CONFIG_PATHS = new Set([
  'app.name', 'app.kind', 'host', 'packageManager',
  'commands.install', 'commands.lint', 'commands.typecheck', 'commands.test', 'commands.build',
  'urls.staging', 'urls.production', 'urls.healthPath',
  'canary.method', 'canary.steps', 'canary.timed',
  'release.batching', 'release.tagStyle',
  'github.visibility', 'github.plan', 'github.enforcement',
]);

test('listRecipes returns the nine ids, sorted', () => {
  assert.deepEqual(listRecipes(), IDS);
});

test('every recipe has every field', () => {
  for (const id of IDS) {
    const r = loadRecipe(id);
    assert.equal(r.id, id);
    assert.equal(typeof r.displayName, 'string', id);
    assert.ok(Array.isArray(r.detectFiles), id);
    assert.ok(r.cliInstall === null || typeof r.cliInstall === 'string', id);
    for (const k of ['deployStaging', 'deployProduction', 'rollback', 'canary', 'setEnv']) {
      assert.ok(k in r.commands, `${id}.commands.${k} missing`);
      assert.ok(r.commands[k] === null || typeof r.commands[k] === 'string', `${id}.commands.${k}`);
    }
    assert.ok(Array.isArray(r.secrets) && r.secrets.every((s) => /^[A-Z][A-Z0-9_]*$/.test(s)), `${id} secrets are NAMES`);
    assert.ok(['native', 'flag', 'ota', 'none'].includes(r.canary.method), id);
    assert.ok(r.canary.planRequired === null || typeof r.canary.planRequired === 'string', id);
    assert.ok(typeof r.canary.howTo === 'string' && r.canary.howTo.length > 0, id);
    assert.ok(typeof r.autoDeploy.howToDisable === 'string' && r.autoDeploy.howToDisable.length > 0, id);
    assert.ok(Array.isArray(r.appKinds), id);
    assert.equal(typeof r.testedLive, 'boolean', id);
    assert.match(r.docsCheckedOn, /^2026-12-\d\d$/, id);
    assert.ok(Array.isArray(r.sources), id);
    if (id !== 'generic') {
      assert.ok(r.sources.length > 0 && r.sources.every((u) => u.startsWith('https://')), `${id} sources`);
    }
  }
});

test('every recipe id has a matching references/hosts/<id>.md', () => {
  for (const id of IDS) {
    const p = path.join(hostsDir, `${id}.md`);
    assert.ok(existsSync(p), `${id}.md missing`);
    assert.ok(readFileSync(p, 'utf8').trim().length > 200, `${id}.md is empty`);
  }
  for (const f of ['mobile-stores.md', 'README.md']) assert.ok(existsSync(path.join(hostsDir, f)), f);
  const extra = readdirSync(hostsDir).filter((f) => f.endsWith('.md') && ![...IDS, 'mobile-stores', 'README'].includes(f.slice(0, -3)));
  assert.deepEqual(extra, []);
});

test('generic has null commands', () => {
  const r = loadRecipe('generic');
  for (const [k, v] of Object.entries(r.commands)) assert.equal(v, null, k);
  assert.equal(r.canary.method, 'flag');
});

test('only recipes run end to end against the real host claim to be tested live', () => {
  // Netlify was run live (tests/e2e-results.md); every other host is still docs-only.
  const LIVE = ['netlify'];
  for (const id of IDS) assert.equal(loadRecipe(id).testedLive, LIVE.includes(id), id);
});

test('a native canary names the plan it needs or null', () => {
  for (const id of IDS) {
    const c = loadRecipe(id).canary;
    if (c.method === 'native') {
      assert.ok(c.planRequired === null || (typeof c.planRequired === 'string' && c.planRequired.length > 0), id);
    }
  }
});

test('commands has canary and setEnv keys (value or null)', () => {
  for (const id of IDS) {
    const { commands } = loadRecipe(id);
    assert.ok(Object.hasOwn(commands, 'canary'), id);
    assert.ok(Object.hasOwn(commands, 'setEnv'), id);
  }
});

test('a recipe whose canary.method is native has a non-null commands.canary', () => {
  let seen = 0;
  for (const id of IDS) {
    const r = loadRecipe(id);
    if (r.canary.method === 'native') {
      seen++;
      assert.equal(typeof r.commands.canary, 'string', id);
    }
  }
  assert.ok(seen >= 1, 'at least one native recipe exists');
});

test('commands only use config placeholders that exist', () => {
  for (const id of IDS) {
    const r = loadRecipe(id);
    for (const [k, v] of Object.entries(r.commands)) {
      if (v === null) continue;
      for (const m of v.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) {
        assert.ok(CONFIG_PATHS.has(m[1]) || m[1].startsWith('stress.'), `${id}.commands.${k}: unknown placeholder ${m[1]}`);
      }
    }
    assert.ok(CONFIG_ROOTS.length > 0);
  }
});

test('loadRecipe throws a clear error listing valid ids for an unknown id', () => {
  assert.throws(() => loadRecipe('heroku'), (e) => e instanceof Error && /heroku/.test(e.message) && /netlify/.test(e.message) && /vercel/.test(e.message));
  assert.throws(() => loadRecipe('../config'), /unknown|not a/i);
});

test('loadRecipe works from another cwd (path is module-relative)', () => {
  const prev = process.cwd();
  process.chdir(path.dirname(root));
  try { assert.equal(loadRecipe('fly').id, 'fly'); } finally { process.chdir(prev); }
});

test('recipes and references carry no personal data placeholders issues', () => {
  const dirs = [path.join(root, 'skills', 'ship-safely', 'recipes'), hostsDir];
  for (const d of dirs) for (const f of readdirSync(d)) {
    const t = readFileSync(path.join(d, f), 'utf8');
    assert.ok(!/[A-Za-z]:[\\/]Users/i.test(t), `${f} has a local path`);
    assert.ok(!/@gmail\.com|@outlook\./i.test(t), `${f} has a personal email`);
  }
});

const CONTRACT_VARS = new Set([
  'DEPLOY_SHA', 'PREVIOUS_SHA', 'ROLLBACK_REF', 'ROLLBACK_SHA', 'PERCENT', 'STEP_INDEX', 'CANARY_STEPS',
  'CANARY_DEPLOYMENT', 'CANARY_GROUP', 'NAME', 'VALUE', 'SHIP_COMPOSE_FILE',
  'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_TOKEN', 'GITHUB_ACTOR', 'GITHUB_REPOSITORY', 'GITHUB_WORKSPACE', 'HOME',
]);
const LOCAL_VARS = new Set(['IMAGE', 'IMG_TAG', 'HOST', 'SSH', 'STAGES', 'GOOD_URL']);
// Secrets the host CLI reads from the environment by itself (never written in a command).
const READ_BY_CLI = new Set(['VERCEL_ORG_ID', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'FLY_API_TOKEN', 'EXPO_TOKEN', 'NETLIFY_AUTH_TOKEN']);

test('every $VAR a command reads is a declared secret, a documented runtime variable, or a local it sets', () => {
  for (const id of IDS) {
    const r = loadRecipe(id);
    for (const [k, v] of Object.entries(r.commands)) {
      if (v === null) continue;
      for (const m of v.matchAll(/\$\{?([A-Z][A-Z0-9_]*)/g)) {
        const n = m[1];
        assert.ok(r.secrets.includes(n) || CONTRACT_VARS.has(n) || LOCAL_VARS.has(n), `${id}.commands.${k} uses undeclared $${n}`);
      }
    }
  }
});

test('every declared secret is used by some command or read by the host CLI itself', () => {
  for (const id of IDS) {
    const r = loadRecipe(id);
    const all = Object.values(r.commands).filter(Boolean).join('\n');
    for (const s of r.secrets) {
      if (READ_BY_CLI.has(s)) continue;
      assert.ok(all.includes(s), `${id}: secret ${s} is never used`);
    }
  }
});

test('every command is valid bash syntax (bash -n)', (t) => {
  const probe = spawnSync('bash', ['-c', 'true']);
  if (probe.error || probe.status !== 0) return t.skip('bash not available');
  for (const id of IDS) {
    for (const [k, v] of Object.entries(loadRecipe(id).commands)) {
      if (v === null) continue;
      const r = spawnSync('bash', ['-n'], { input: v.replace(/\{\{[^}]+\}\}/g, 'x') });
      assert.equal(r.status, 0, `${id}.commands.${k}: ${r.stderr}`);
    }
  }
});

test('cliInstall pins a version', () => {
  for (const id of IDS) {
    const c = loadRecipe(id).cliInstall;
    if (c === null) continue;
    assert.doesNotMatch(c, /@latest/, id);
    assert.match(c, /@\d+|v\d+\.\d+\.\d+/, `${id} cliInstall must pin a version`);
  }
});

test('no recipe or host guide mentions plan-internal "Task <n>" references', () => {
  const dirs = [path.join(root, 'skills', 'ship-safely', 'recipes'), hostsDir];
  for (const d of dirs) for (const f of readdirSync(d)) {
    assert.doesNotMatch(readFileSync(path.join(d, f), 'utf8'), /\bTask \d/, f);
  }
});

test('hosts/README.md documents every runtime variable the commands may read', () => {
  const readme = readFileSync(path.join(hostsDir, 'README.md'), 'utf8');
  for (const v of CONTRACT_VARS) {
    if (v === 'HOME' || v === 'GITHUB_OUTPUT' || v === 'GITHUB_PATH') continue;
    assert.ok(readme.includes(v), `README.md does not document ${v}`);
  }
  assert.match(readme, /permissions: packages: write/);
});

test('docker-vps uses the project compose file, not an invented deploy/ path', () => {
  const all = Object.values(loadRecipe('docker-vps').commands).filter(Boolean).join(String.fromCharCode(10));
  assert.doesNotMatch(all, /deploy\/docker-compose/);
  assert.match(all, /SHIP_COMPOSE_FILE/);
});

test('fly rollback is a plain redeploy (no canary strategy that needs health checks)', () => {
  const r = loadRecipe('fly').commands;
  assert.doesNotMatch(r.rollback, /--strategy/);
  assert.match(r.deployProduction, /--strategy canary/);
});

test('vercel rollback aborts a running rollout only when CANARY_DEPLOYMENT is set', () => {
  const rb = loadRecipe('vercel').commands.rollback;
  assert.match(rb, /if \[ -n "\$CANARY_DEPLOYMENT" \]; then[\s\S]*rolling-release abort[\s\S]*else[\s\S]*vercel promote/);
});

test('expo-eas canary uses only documented flags (no --json)', () => {
  const c = loadRecipe('expo-eas').commands.canary;
  assert.doesNotMatch(c, /--json/);
  assert.match(c, /update:edit "\$CANARY_GROUP" --rollout-percentage/);
});

test('recipes carry no previewUrl, and the loader rejects command keys it does not know', () => {
  for (const id of IDS) assert.ok(!('previewUrl' in loadRecipe(id).commands), `${id} still has previewUrl`);
  const vercel = loadRecipe('vercel');
  assert.doesNotThrow(() => validateRecipe('vercel', vercel));
  const withPreview = { ...vercel, commands: { ...vercel.commands, previewUrl: 'vercel deploy' } };
  assert.throws(() => validateRecipe('vercel', withPreview), /commands\.previewUrl/);
});

// Which environments a secret belongs in, from its name (the setup guidance and the host files).
function environmentsFor(name) {
  if (name.endsWith('_STAGING')) return ['staging'];
  if (name.endsWith('_PRODUCTION')) return ['production'];
  return ['staging', 'production'];
}

test('staging commands use no production secret, production commands no staging secret', () => {
  let checked = 0;
  for (const id of IDS) {
    const r = loadRecipe(id);
    const reads = (cmd) => r.secrets.filter((n) => typeof cmd === 'string' && new RegExp(`\\$\\{?${n}\\b`).test(cmd));
    for (const n of reads(r.commands.deployStaging)) {
      checked += 1;
      assert.ok(environmentsFor(n).includes('staging'), `${id}: deployStaging reads ${n}`);
    }
    for (const key of ['deployProduction', 'rollback', 'canary', 'setEnv']) {
      for (const n of reads(r.commands[key])) {
        checked += 1;
        assert.ok(environmentsFor(n).includes('production'), `${id}: ${key} reads ${n}`);
      }
    }
  }
  assert.ok(checked >= 30, `only ${checked} secret reads were checked`);
});

const tick = (s) => '`' + s + '`';
function envLabel(envs) {
  if (envs.length === 1) return `(environment ${tick(envs[0])})`;
  return `(environments ${envs.slice(0, -1).map(tick).join(', ')} and ${tick(envs.at(-1))})`;
}

test('each host file says which environments every secret goes in, and that private Free uses repository secrets', () => {
  assert.equal(envLabel(['staging']), '(environment `staging`)');
  assert.equal(envLabel(['production']), '(environment `production`)');
  assert.equal(envLabel(['staging', 'production']), '(environments `staging` and `production`)');
  let lines = 0;
  for (const id of IDS) {
    const r = loadRecipe(id);
    if (r.secrets.length === 0) continue;
    const md = readFileSync(path.join(hostsDir, `${id}.md`), 'utf8').replace(/\r\n/g, '\n');
    for (const n of r.secrets) {
      const expected = `- ${tick(n)} ${envLabel(environmentsFor(n))}:`;
      assert.ok(md.split('\n').some((l) => l.startsWith(expected)), `${id}.md has no line starting "${expected}"`);
      lines += 1;
    }
    assert.match(md, /private repository on GitHub Free[^.]*repository secrets?/i, `${id}.md: the private Free rule`);
    assert.doesNotMatch(md, /production-rollback/, `${id}.md: there is no rollback environment`);
  }
  assert.ok(lines >= 20, `only ${lines} secret lines were checked`);
});

test('only hosts whose deploy command builds the project itself build in the deploy job', () => {
  const inDeploy = IDS.filter((id) => loadRecipe(id).buildsInDeploy === true);
  assert.deepEqual(inDeploy, ['cloudflare', 'expo-eas', 'vercel']);
  for (const id of IDS) assert.equal(typeof loadRecipe(id).buildsInDeploy, 'boolean', id);
  const netlify = loadRecipe('netlify');
  const { buildsInDeploy, ...without } = netlify;
  assert.equal(buildsInDeploy, false);
  assert.throws(() => validateRecipe('netlify', without), /buildsInDeploy must be a boolean/);
  assert.throws(() => validateRecipe('netlify', { ...netlify, buildsInDeploy: 'no' }), /buildsInDeploy must be a boolean/);
});

test('netlify only uploads what the build job built (--no-build on every deploy)', () => {
  const { commands } = loadRecipe('netlify');
  let deploys = 0;
  for (const [k, cmd] of Object.entries(commands)) {
    if (cmd === null) continue;
    for (const m of cmd.matchAll(/netlify deploy\b[^\n&;|]*/g)) {
      deploys += 1;
      assert.match(m[0], /\s--no-build(\s|$)/, `${k}: ${m[0]}`);
    }
  }
  assert.equal(deploys, 4, 'staging, production, rollback and the redeploy after a flag change');
});

test('npm-installed host CLIs are pinned to an exact version with install scripts off', () => {
  for (const id of IDS) {
    const c = loadRecipe(id).cliInstall;
    if (c === null || !/\bnpm i/.test(c)) continue;
    assert.match(c, /@\d+\.\d+\.\d+(\s|$)/, `${id}: exact version`);
    // The Railway package downloads its program in its install script, so it keeps scripts on
    // (the deploy job installs it before any secret is in the environment).
    if (id === 'railway') assert.doesNotMatch(c, /--ignore-scripts/, id);
    else assert.match(c, /--ignore-scripts/, `${id}: install scripts off`);
  }
});

test('only a host that builds each deploy from git skips the GitHub build of the rollback target', () => {
  const fromGit = IDS.filter((id) => loadRecipe(id).deploysFromGit === true);
  assert.deepEqual(fromGit, ['render']);
  for (const id of IDS) assert.equal(typeof loadRecipe(id).deploysFromGit, 'boolean', id);
  const { deploysFromGit, ...without } = loadRecipe('render');
  assert.equal(deploysFromGit, true);
  assert.throws(() => validateRecipe('render', without), /deploysFromGit must be a boolean/);
});
