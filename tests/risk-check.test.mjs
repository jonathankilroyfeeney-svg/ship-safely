import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assessRisk, majorBumps, globToRegExp } from '../skills/ship-safely/scripts/risk-check.mjs';
import { DEFAULTS } from '../skills/ship-safely/scripts/lib/config.mjs';
import { loadRecipe } from '../skills/ship-safely/scripts/lib/recipes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'skills', 'ship-safely', 'scripts', 'risk-check.mjs');

const cfg = (canary = {}) => ({ ...structuredClone(DEFAULTS), canary: { ...DEFAULTS.canary, ...canary } });
const f = (path, added = 5, removed = 1) => ({ path, added, removed });

test('migration file is high', () => {
  const r = assessRisk({ files: [f('db/migrations/001_users.sql')], config: cfg(), recipe: loadRecipe('generic') });
  assert.equal(r.level, 'high');
  assert.equal(r.recommended, 'canary');
  assert.ok(r.reasons.some((x) => x.includes('db/migrations/001_users.sql')));
});

test('css-only change is low and still reports canary available', () => {
  const r = assessRisk({ files: [f('src/styles/app.css')], config: cfg(), recipe: loadRecipe('generic') });
  assert.equal(r.level, 'low');
  assert.equal(r.recommended, 'full');
  assert.equal(r.canary.available, true);
  assert.equal(r.canary.method, 'flag');
});

test('windows backslash paths match the same as forward slashes', () => {
  const recipe = loadRecipe('generic');
  const a = assessRisk({ files: [f('db\\migrations\\001.sql')], config: cfg(), recipe });
  const b = assessRisk({ files: [f('db/migrations/001.sql')], config: cfg(), recipe });
  assert.equal(a.level, 'high');
  assert.deepEqual(a, b);
});

test('glob matcher handles ** and * the minimatch way', () => {
  const m = (g, p) => globToRegExp(g).test(p);
  assert.ok(m('**/auth/**', 'auth/login.ts'));
  assert.ok(m('**/auth/**', 'src/deep/auth/login.ts'));
  assert.ok(!m('**/auth/**', 'src/author/login.ts'));
  assert.ok(m('**/*.env*', '.env'));
  assert.ok(m('**/*.env*', 'apps/web/prod.env.local'));
  assert.ok(m('.github/**', '.github/workflows/ci.yml'));
  assert.ok(!m('src/*.js', 'src/a/b.js'));
  assert.ok(m('src/*.js', 'src/b.js'));
});

test('many files across many folders is high', () => {
  const files = [];
  for (const d of ['a', 'b', 'c', 'd']) for (let i = 0; i < 6; i++) files.push(f(`${d}/file${i}.ts`));
  const r = assessRisk({ files, config: cfg(), recipe: loadRecipe('generic') });
  assert.equal(r.level, 'high');
  assert.ok(r.reasons.some((x) => /24 files/.test(x) && /4 top-level folders/.test(x)));
  // boundary: exactly 20 files or exactly 3 folders is not enough
  const twenty = files.slice(0, 20);
  assert.equal(assessRisk({ files: twenty, config: cfg(), recipe: loadRecipe('generic') }).level, 'low');
  const threeFolders = files.filter((x) => !x.path.startsWith('d/')).concat([f('a/x.ts'), f('a/y.ts'), f('a/z.ts'), f('a/w.ts')]);
  assert.ok(threeFolders.length > 20);
  assert.equal(assessRisk({ files: threeFolders, config: cfg(), recipe: loadRecipe('generic') }).level, 'low');
});

test('high with no canary recommends full and says why', () => {
  const r = assessRisk({ files: [f('db/migrations/1.sql')], config: cfg({ method: 'none' }), recipe: loadRecipe('generic') });
  assert.equal(r.level, 'high');
  assert.equal(r.recommended, 'full');
  assert.equal(r.canary.available, false);
  assert.match(r.canary.note, /no canary/i);
  assert.ok(r.reasons.some((x) => /no canary/i.test(x)));
});

test('native canary needing a plan falls back to flag with a note', () => {
  const recipe = loadRecipe('vercel');
  assert.ok(recipe.canary.planRequired);
  const r = assessRisk({ files: [f('src/app.css')], config: cfg(), recipe });
  assert.equal(r.canary.available, true);
  assert.equal(r.canary.method, 'native');
  assert.ok(r.canary.note.includes(recipe.canary.planRequired));
  assert.match(r.canary.note, /feature-flag canary works instead/);
});

test('config canary method overrides the recipe default', () => {
  const r = assessRisk({ files: [f('a.css')], config: cfg({ method: 'flag' }), recipe: loadRecipe('vercel') });
  assert.equal(r.canary.method, 'flag');
  assert.doesNotMatch(r.canary.note, /plan/i);
});

test('every reason is listed', () => {
  const files = [f('db/migrations/1.sql'), f('src/auth/login.ts'), f('src/routes/new.ts', 10, 0)];
  const deps = [{ name: 'react', from: '^18.2.0', to: '^19.0.0' }];
  const r = assessRisk({ files, config: cfg(), recipe: loadRecipe('generic'), deps });
  assert.equal(r.level, 'high');
  const text = r.reasons.join('\n');
  assert.match(text, /db\/migrations\/1\.sql/);
  assert.match(text, /src\/auth\/login\.ts/);
  assert.match(text, /react.*\^18\.2\.0.*\^19\.0\.0/);
  assert.match(text, /src\/routes\/new\.ts/);
});

test('medium paths and new route or page files are medium', () => {
  const recipe = loadRecipe('generic');
  const m = assessRisk({ files: [f('src/api/users.ts')], config: cfg(), recipe });
  assert.equal(m.level, 'medium');
  assert.equal(m.recommended, 'canary');
  const page = assessRisk({ files: [f('app/pricing/page.tsx', 30, 0)], config: cfg(), recipe });
  assert.equal(page.level, 'medium');
  const edited = assessRisk({ files: [f('app/pricing/page.tsx', 3, 2)], config: cfg(), recipe });
  assert.equal(edited.level, 'low');
});

test('a new test file is not a new route or page, even when it is named like one', () => {
  const recipe = loadRecipe('generic');
  for (const p of ['test/page.test.mjs', 'tests/pages/home.test.ts', 'src/pages/__tests__/home.tsx', 'e2e/page.spec.ts', 'app/pricing/page.test.tsx']) {
    const r = assessRisk({ files: [f(p, 20, 0)], config: cfg(), recipe });
    assert.equal(r.level, 'low', `${p}: ${r.reasons.join(' ')}`);
  }
  // A real new page beside its tests still counts.
  const both = assessRisk({ files: [f('app/pricing/page.tsx', 30, 0), f('app/pricing/page.test.tsx', 20, 0)], config: cfg(), recipe });
  assert.equal(both.level, 'medium');
  assert.deepEqual(both.reasons, ['app/pricing/page.tsx looks like a new route or page.']);
});

test('medium with no canary recommends full', () => {
  const r = assessRisk({ files: [f('src/api/users.ts')], config: cfg({ method: 'none' }), recipe: loadRecipe('generic') });
  assert.equal(r.recommended, 'full');
});

test('majorBumps ignores range prefixes, minors and unparseable versions', () => {
  const before = { dependencies: { a: '^1.2.3', b: '~2.0.0', c: '1.0.0', d: 'latest', e: '1.0.0' }, devDependencies: { f: '>=3.0.0' } };
  const after = { dependencies: { a: '^2.0.0', b: '~2.9.0', c: 'workspace:*', d: '^5.0.0', e: '1.0.0', g: '^9.0.0' }, devDependencies: { f: '^4.1.0' } };
  assert.deepEqual(majorBumps(before, after).map((x) => x.name).sort(), ['a', 'f']);
  assert.deepEqual(majorBumps(null, after), []);
  assert.deepEqual(majorBumps(before, null), []);
});

function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('CLI reads the git diff and package.json majors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ship-safely-risk-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { react: '^18.0.0' } }));
    writeFileSync(join(dir, 'a.txt'), 'x');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'checkout', '-q', '-b', 'feat');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }));
    mkdirSync(join(dir, 'src', 'auth'), { recursive: true });
    writeFileSync(join(dir, 'src', 'auth', 'x.ts'), 'x');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'change');
    const r = spawnSync(process.execPath, [cli, '--base', 'main', '--project', dir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.level, 'high');
    assert.ok(out.reasons.some((x) => x.includes('src/auth/x.ts')));
    assert.ok(out.reasons.some((x) => x.includes('react')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rejects a base that looks like an option', () => {
  const r = spawnSync(process.execPath, [cli, '--base', '--output=/tmp/x'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /base/);
  const r2 = spawnSync(process.execPath, [cli, '--base=-x'], { encoding: 'utf8' });
  assert.equal(r2.status, 2);
});
