import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { detectStack } from '../skills/ship-safely/scripts/detect-stack.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => join(here, 'fixtures', name);
const cli = join(here, '..', 'skills', 'ship-safely', 'scripts', 'detect-stack.mjs');

function tempProject(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ship-safely-detect-'));
  for (const [rel, body] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  return dir;
}

test('netlify-vite: single host, npm, vitest, spec files, workflows', () => {
  const d = detectStack(fx('netlify-vite'));
  assert.deepEqual(d.hosts, ['netlify']);
  assert.equal(d.host, 'netlify');
  assert.equal(d.ambiguous, false);
  assert.equal(d.packageManager, 'npm');
  assert.equal(d.language, 'node');
  assert.deepEqual(d.testTools, ['vitest']);
  assert.equal(d.hasTests, true);
  assert.deepEqual(d.existingWorkflows, ['ci.yml']);
});

test('vercel-next: vercel via vercel.json, pnpm, jest', () => {
  const d = detectStack(fx('vercel-next'));
  assert.equal(d.host, 'vercel');
  assert.equal(d.packageManager, 'pnpm');
  assert.deepEqual(d.testTools, ['jest']);
});

test('vercel via .vercel directory', () => {
  assert.deepEqual(detectStack(fx('vercel-dotdir')).hosts, ['vercel']);
});

test('cloudflare-worker', () => {
  assert.equal(detectStack(fx('cloudflare-worker')).host, 'cloudflare');
});

test('fly-node: yarn, mocha', () => {
  const d = detectStack(fx('fly-node'));
  assert.equal(d.host, 'fly');
  assert.equal(d.packageManager, 'yarn');
  assert.deepEqual(d.testTools, ['mocha']);
});

test('render-python: poetry, pytest, python tests', () => {
  const d = detectStack(fx('render-python'));
  assert.equal(d.host, 'render');
  assert.equal(d.language, 'python');
  assert.equal(d.packageManager, 'poetry');
  assert.deepEqual(d.testTools, ['pytest']);
  assert.equal(d.hasTests, true);
});

test('railway-node: bun, playwright', () => {
  const d = detectStack(fx('railway-node'));
  assert.equal(d.host, 'railway');
  assert.equal(d.packageManager, 'bun');
  assert.deepEqual(d.testTools, ['playwright']);
});

test('expo-eas: host expo-eas and mobile flags', () => {
  const d = detectStack(fx('expo-eas'));
  assert.equal(d.host, 'expo-eas');
  assert.deepEqual(d.mobile, { expo: true, eas: true });
});

test('docker-vps: only when no other host matched', () => {
  const d = detectStack(fx('docker-vps'));
  assert.deepEqual(d.hosts, ['docker-vps']);
  assert.equal(d.host, 'docker-vps');
  const t = tempProject({ 'Dockerfile': 'FROM node\n', 'fly.toml': 'x' });
  try {
    assert.deepEqual(detectStack(t).hosts, ['fly']);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('unknown-node: no host, not ambiguous', () => {
  const d = detectStack(fx('unknown-node'));
  assert.deepEqual(d.hosts, []);
  assert.equal(d.host, null);
  assert.equal(d.ambiguous, false);
  assert.equal(d.packageManager, 'npm');
  assert.deepEqual(d.mobile, { expo: false, eas: false });
});

test('two-hosts: both listed, host null, ambiguous', () => {
  const d = detectStack(fx('two-hosts'));
  assert.deepEqual([...d.hosts].sort(), ['netlify', 'vercel']);
  assert.equal(d.host, null);
  assert.equal(d.ambiguous, true);
});

test('monorepo: multipleApps makes it ambiguous', () => {
  const d = detectStack(fx('monorepo'));
  assert.equal(d.multipleApps, true);
  assert.equal(d.ambiguous, true);
  assert.equal(d.host, null);
});

test('supabase-app: supabase with migrations', () => {
  const d = detectStack(fx('supabase-app'));
  assert.deepEqual(d.database, { kind: 'supabase', migrations: true });
  assert.equal(d.multipleApps, false);
});

test('no-tests: hasTests false, no tools, null database', () => {
  const d = detectStack(fx('no-tests'));
  assert.equal(d.hasTests, false);
  assert.deepEqual(d.testTools, []);
  assert.deepEqual(d.database, { kind: null, migrations: false });
  assert.deepEqual(d.existingWorkflows, []);
});

test('never writes to the project', () => {
  const snap = (dir) => {
    const out = {};
    const walk = (p) => {
      for (const e of readdirSync(p, { withFileTypes: true })) {
        const f = join(p, e.name);
        const s = statSync(f);
        out[f] = s.mtimeMs;
        if (e.isDirectory()) walk(f);
      }
    };
    walk(dir);
    return out;
  };
  for (const name of ['netlify-vite', 'monorepo', 'supabase-app', 'render-python']) {
    const before = snap(fx(name));
    detectStack(fx(name));
    assert.deepEqual(snap(fx(name)), before, name);
  }
});

test('recognises *.test.* files, skips node_modules, in a real project', () => {
  const t = tempProject({
    'package.json': '{"name":"example-app"}',
    'src/a.test.js': '',
  });
  const u = tempProject({
    'package.json': '{"name":"example-app"}',
    'node_modules/pkg/a.test.js': '',
    'node_modules/pkg/package.json': '{}',
    'node_modules/pkg2/package.json': '{}',
  });
  try {
    assert.equal(detectStack(t).hasTests, true);
    const d = detectStack(u);
    assert.equal(d.hasTests, false);
    assert.equal(d.multipleApps, false);
  } finally {
    rmSync(t, { recursive: true, force: true });
    rmSync(u, { recursive: true, force: true });
  }
});

test('database heuristics', () => {
  const cases = [
    [{ 'package.json': '{"dependencies":{"@supabase/supabase-js":"1"}}' }, 'supabase', false],
    [{ 'prisma/schema.prisma': '', 'prisma/migrations/1/migration.sql': '' }, 'prisma', true],
    [{ 'drizzle.config.ts': '', 'drizzle/0000.sql': '' }, 'drizzle', true],
    [{ 'firebase.json': '{}' }, 'firebase', false],
    [{ 'package.json': '{"dependencies":{"pg":"8"}}', 'migrations/1.sql': '' }, 'postgres', true],
  ];
  for (const [files, kind, migrations] of cases) {
    const t = tempProject(files);
    try {
      assert.deepEqual(detectStack(t).database, { kind, migrations }, kind);
    } finally { rmSync(t, { recursive: true, force: true }); }
  }
});

test('CLI prints JSON, exits 2 on missing dir, works through a symlink', () => {
  const ok = spawnSync(process.execPath, [cli, fx('unknown-node')], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).packageManager, 'npm');
  const bad = spawnSync(process.execPath, [cli, join(here, 'fixtures', 'nope')], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.ok(bad.stderr.length > 0);

  const t = tempProject({ x: '' });
  try {
    // A directory junction/symlink to the scripts dir (no privileges needed on Windows).
    const linkDir = join(t, 'linked');
    symlinkSync(dirname(cli), linkDir, 'junction');
    const r = spawnSync(process.execPath, [join(linkDir, 'detect-stack.mjs'), fx('unknown-node')], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).language, 'node');
  } finally { rmSync(t, { recursive: true, force: true }); }
});
