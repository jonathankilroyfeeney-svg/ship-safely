import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderTemplate, mergeValues, renderProject } from '../skills/ship-safely/scripts/render.mjs';
import { DEFAULTS } from '../skills/ship-safely/scripts/lib/config.mjs';
import { loadRecipe } from '../skills/ship-safely/scripts/lib/recipes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatesDir = path.join(root, 'tests', 'fixtures', 'templates-basic');
const renderCli = path.join(root, 'skills', 'ship-safely', 'scripts', 'render.mjs');
const cfg = (over = {}) => ({ ...structuredClone(DEFAULTS), ...over });
const tmp = () => mkdtempSync(path.join(tmpdir(), 'ss-render-'));

test('replaces dotted paths', () => {
  const r = renderTemplate('hi {{app.name}} v{{version}} {{canary.steps}} {{stress.enabled}}', {
    app: { name: 'example-app' }, version: 1, canary: { steps: [5, 25, 100] }, stress: { enabled: true },
  });
  assert.equal(r.output, 'hi example-app v1 5,25,100 true');
  assert.deepEqual(r.unfilled, []);
});

test('missing value becomes a FILL_ME marker and is listed', () => {
  const r = renderTemplate('a {{x.y}} b {{x.y}} c {{app.name}}', { app: {} });
  assert.equal(r.output, 'a __FILL_ME__x.y__ b __FILL_ME__x.y__ c __FILL_ME__app.name__');
  assert.deepEqual(r.unfilled, ['app.name', 'x.y']);
});

test('null value is treated as missing', () => {
  const r = renderTemplate('{{app.name}}', { app: { name: null } });
  assert.equal(r.output, '__FILL_ME__app.name__');
  assert.deepEqual(r.unfilled, ['app.name']);
});

test('object value is an error naming the path', () => {
  assert.throws(() => renderTemplate('{{app}}', { app: { name: 'x' } }), /app/);
});

test('leaves GitHub expressions untouched', () => {
  const t = 'a ${{ github.sha }} b ${{secrets.TOKEN}} c ${{ secrets.X }}';
  const r = renderTemplate(t, {});
  assert.equal(r.output, t);
  assert.deepEqual(r.unfilled, []);
});

test('if-block kept when truthy and dropped when falsy', () => {
  const t = 'a\n{{#if on}}\nkept\n{{/if}}\n{{#if off}}\ndropped\n{{/if}}\n{{#if empty}}x{{/if}}{{#if none}}y{{/if}}z\n';
  const r = renderTemplate(t, { on: true, off: false, empty: [], none: null });
  assert.equal(r.output, 'a\nkept\nz\n');
  assert.deepEqual(r.unfilled, []);
});

test('if-block truthiness: 0 and empty string are falsy, non-empty array truthy', () => {
  const t = '{{#if a}}A{{/if}}{{#if b}}B{{/if}}{{#if c}}C{{/if}}';
  assert.equal(renderTemplate(t, { a: 0, b: '', c: [1] }).output, 'C');
});

test('placeholders inside a dropped block are not listed', () => {
  const r = renderTemplate('{{#if off}}{{nope.value}}{{/if}}', { off: false });
  assert.equal(r.output, '');
  assert.deepEqual(r.unfilled, []);
});

test('nested if is an error', () => {
  assert.throws(() => renderTemplate('a\n{{#if x}}\n{{#if y}}\n{{/if}}\n{{/if}}\n', {}), /line 3/);
});

test('unclosed if and stray close are errors', () => {
  assert.throws(() => renderTemplate('a\n{{#if x}}\nb\n', {}), /line 2/);
  assert.throws(() => renderTemplate('a\n{{/if}}\n', {}), /line 2/);
});

test('CRLF template stays CRLF', () => {
  const t = 'a\r\n{{#if on}}\r\nb {{app.name}}\r\n{{/if}}\r\nc\r\n';
  const r = renderTemplate(t, { on: true, app: { name: 'example-app' } });
  assert.equal(r.output, 'a\r\nb example-app\r\nc\r\n');
});

test('multi-line value is indented to the placeholder column', () => {
  const t = 'run: |\n    {{cmd}}\nafter\n';
  const r = renderTemplate(t, { cmd: 'one\ntwo\n\nthree' });
  assert.equal(r.output, 'run: |\n    one\n    two\n\n    three\nafter\n');
});

test('multi-line value uses CRLF in a CRLF template', () => {
  const r = renderTemplate('  {{cmd}}\r\n', { cmd: 'one\ntwo' });
  assert.equal(r.output, '  one\r\n  two\r\n');
});

test('mergeValues: config command beats recipe command', () => {
  const recipe = loadRecipe('vercel');
  const v = mergeValues(cfg({ commands: { ...DEFAULTS.commands, deployStaging: 'my-deploy' } }), recipe);
  assert.equal(v.commands.deployStaging, 'my-deploy');
  assert.equal(v.commands.deployProduction, recipe.commands.deployProduction.replaceAll('{{app.name}}', '__FILL_ME__app.name__'));
});

test('mergeValues: null config command is filled from the recipe, recipe-only keys come through', () => {
  const recipe = loadRecipe('vercel');
  const v = mergeValues(cfg({ app: { name: 'example-app', kind: 'web' } }), recipe);
  assert.equal(v.commands.rollback, recipe.commands.rollback.replaceAll('{{app.name}}', 'example-app'));
  assert.equal(v.commands.canary, recipe.commands.canary?.replaceAll('{{app.name}}', 'example-app') ?? null);
  assert.equal(v.recipe.id, 'vercel');
  assert.deepEqual(v.recipe.secrets, recipe.secrets);
  assert.equal(v.recipe.canaryMethod, recipe.canary.method);
});

test('mergeValues: config canary method overrides the recipe one', () => {
  const v = mergeValues(cfg({ canary: { ...DEFAULTS.canary, method: 'flag' } }), loadRecipe('vercel'));
  assert.equal(v.recipe.canaryMethod, 'flag');
});

test('mergeValues: derived booleans', () => {
  const g = loadRecipe('generic');
  const web = mergeValues(cfg({ app: { name: 'a', kind: 'server' }, github: { ...DEFAULTS.github, visibility: 'public' } }), g);
  assert.equal(web.app.web, true);
  assert.equal(web.app.mobile, false);
  assert.equal(web.github.public, true);
  const mob = mergeValues(cfg({ app: { name: 'a', kind: 'mobile-ota' }, github: { ...DEFAULTS.github, visibility: 'private' } }), g);
  assert.equal(mob.app.web, false);
  assert.equal(mob.app.mobile, true);
  assert.equal(mob.github.public, false);
});

test('mergeValues: derived switches and values for the workflow templates', () => {
  const web = mergeValues(cfg({ app: { name: 'a', kind: 'web' } }), loadRecipe('vercel'));
  assert.equal(web.github.private, true);
  assert.deepEqual(web.when, {
    web: true,
    stress: true, noStress: false,
    canaryNative: true, canaryFlag: false, canaryOta: false, canaryNone: false,
    packages: false, canaryNeedsId: true, canaryNeedsPrevious: false,
    prebuilt: false, buildsInDeploy: true, deploysFromGit: false, rollbackBuild: false,
  });
  assert.equal(web.run.cliInstall, 'npm i -g --ignore-scripts vercel@68.6.0');
  assert.match(web.run.build, /^echo /, 'no build command -> a harmless echo, never a FILL_ME marker');
  // Each environment's steps get only the names meant for it (by suffix); shared names go to both.
  assert.deepEqual(web.recipe.secretsEnvStaging.split('\n'), [
    'VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}',
    'VERCEL_ORG_ID: ${{ secrets.VERCEL_ORG_ID }}',
    'VERCEL_PROJECT_ID_STAGING: ${{ secrets.VERCEL_PROJECT_ID_STAGING }}',
  ]);
  assert.deepEqual(web.recipe.secretsEnvProduction.split('\n'), [
    'VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}',
    'VERCEL_ORG_ID: ${{ secrets.VERCEL_ORG_ID }}',
    'VERCEL_PROJECT_ID_PRODUCTION: ${{ secrets.VERCEL_PROJECT_ID_PRODUCTION }}',
  ]);
  assert.equal(web.recipe.secretsEnv, undefined, 'no list that mixes both environments');

  const off = mergeValues(cfg({
    app: { name: 'a', kind: 'server' }, stress: { ...DEFAULTS.stress, enabled: false },
    commands: { ...DEFAULTS.commands, build: 'make' }, github: { ...DEFAULTS.github, visibility: 'public' },
    secrets: ['EXTRA_KEY', 'NETLIFY_AUTH_TOKEN'],
  }), loadRecipe('netlify'));
  assert.equal(off.github.private, false);
  assert.equal(off.when.stress, false);
  assert.equal(off.when.noStress, true);
  assert.equal(off.when.canaryFlag, true);
  assert.equal(off.run.build, 'make');
  assert.match(off.run.cliInstall, /netlify-cli/);
  assert.equal(off.when.prebuilt, true, 'netlify deploys what a separate build job built');
  assert.equal(off.when.buildsInDeploy, false);
  assert.equal(off.when.rollbackBuild, true, 'netlify puts back a build of the old release made before the deploy');
  const render = mergeValues(cfg({ app: { name: 'a', kind: 'web' } }), loadRecipe('render'));
  assert.equal(render.when.prebuilt, true);
  assert.equal(render.when.deploysFromGit, true);
  assert.equal(render.when.rollbackBuild, false, 'Render rebuilds the old release from git');
  assert.deepEqual(off.recipe.secretsEnvStaging.split('\n'), [
    'NETLIFY_AUTH_TOKEN: ${{ secrets.NETLIFY_AUTH_TOKEN }}',
    'NETLIFY_SITE_ID_STAGING: ${{ secrets.NETLIFY_SITE_ID_STAGING }}',
    'EXTRA_KEY: ${{ secrets.EXTRA_KEY }}',
  ]);
  assert.deepEqual(off.recipe.secretsEnvProduction.split('\n'), [
    'NETLIFY_AUTH_TOKEN: ${{ secrets.NETLIFY_AUTH_TOKEN }}',
    'NETLIFY_SITE_ID_PRODUCTION: ${{ secrets.NETLIFY_SITE_ID_PRODUCTION }}',
    'EXTRA_KEY: ${{ secrets.EXTRA_KEY }}',
  ]);

  const mob = mergeValues(cfg({ app: { name: 'a', kind: 'mobile-ota' } }), loadRecipe('expo-eas'));
  assert.equal(mob.when.web, false);
  assert.equal(mob.when.stress, false, 'no stress test for mobile apps even when enabled');
  assert.equal(mob.when.noStress, true);
  assert.equal(mob.when.canaryOta, true);

  const cf = mergeValues(cfg({ app: { name: 'a', kind: 'web' } }), loadRecipe('cloudflare'));
  assert.equal(cf.when.canaryNeedsPrevious, true);
  assert.equal(cf.when.canaryNeedsId, false);
  assert.equal(off.when.canaryNeedsId, false, 'a flag canary never needs an id');
  assert.equal(mob.when.canaryNeedsId, true, 'EAS needs the update group id on later steps');
  const vercelFlag = mergeValues(cfg({ canary: { ...DEFAULTS.canary, method: 'flag' } }), loadRecipe('vercel'));
  assert.equal(vercelFlag.when.canaryNeedsId, false, 'the native canary command is not used by a flag canary');
  const cfFlag = mergeValues(cfg({ app: { name: 'a', kind: 'web' }, canary: { ...DEFAULTS.canary, method: 'flag' } }), loadRecipe('cloudflare'));
  assert.equal(cfFlag.when.canaryNeedsPrevious, false, 'a flag canary on Cloudflare can be the first release');

  const docker = mergeValues(cfg({ app: { name: 'a', kind: 'web' } }), loadRecipe('docker-vps'));
  assert.equal(docker.when.packages, true);
  assert.match(docker.run.cliInstall, /^echo /);
  for (const env of [docker.recipe.secretsEnvStaging, docker.recipe.secretsEnvProduction]) {
    assert.match(env, /^GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
  }
  assert.doesNotMatch(docker.recipe.secretsEnvStaging, /VPS_HOST_PRODUCTION/);
  assert.doesNotMatch(docker.recipe.secretsEnvProduction, /VPS_HOST_STAGING/);

  const none = mergeValues(cfg({ canary: { ...DEFAULTS.canary, method: 'none' } }), loadRecipe('generic'));
  assert.equal(none.when.canaryNone, true);
  assert.equal(none.when.canaryFlag, false);
  assert.equal(none.recipe.secretsEnvStaging, '');
  assert.equal(none.recipe.secretsEnvProduction, '');
  assert.equal(none.when.prebuilt, true, 'generic: the commands of the user get the files of the build job');
  assert.equal(none.when.web, true, 'kind not set yet counts as web, so markers show up instead of silently missing checks');
});

test('mergeValues does not mutate its inputs', () => {
  const c = cfg();
  const before = JSON.stringify(c);
  mergeValues(c, loadRecipe('vercel'));
  assert.equal(JSON.stringify(c), before);
});

test('renderProject writes files in the right places', () => {
  const dir = tmp();
  try {
    const config = cfg({ app: { name: 'example-app', kind: 'web' } });
    const res = renderProject({ config, recipe: loadRecipe('generic'), projectDir: dir, starterTests: true, templatesDir });
    assert.deepEqual(res.written.slice().sort(), [
      '.github/dependabot.yml', '.github/ship-safely/check.mjs', '.github/workflows/deploy.yml', 'RELEASING.md', 'tests/smoke.mjs',
    ]);
    assert.equal(readFileSync(path.join(dir, 'RELEASING.md'), 'utf8'), '# Releasing example-app\n');
    assert.equal(readFileSync(path.join(dir, '.github', 'dependabot.yml'), 'utf8'), 'version: 2\n# example-app\n');
    const wf = readFileSync(path.join(dir, '.github/workflows/deploy.yml'), 'utf8');
    assert.match(wf, /\$\{\{ github\.sha \}\} \$\{\{secrets\.TOKEN\}\}/);
    assert.deepEqual(res.unfilled, ['commands.deployStaging']);
    assert.match(wf, /__FILL_ME__commands\.deployStaging__/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('renderProject lists markers that came from recipe commands', () => {
  const dir = tmp();
  try {
    const config = cfg({ app: { name: null, kind: 'web' } });
    const recipe = { ...loadRecipe('generic'), commands: { ...loadRecipe('generic').commands, deployStaging: 'deploy {{app.name}}' } };
    const res = renderProject({ config, recipe, projectDir: dir, starterTests: false, templatesDir });
    assert.ok(res.unfilled.includes('app.name'));
    assert.equal(readFileSync(path.join(dir, '.github/workflows/deploy.yml'), 'utf8').includes('deploy __FILL_ME__app.name__'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('starter tests are skipped when starterTests is false, and never overwrite user files', () => {
  const dir = tmp();
  try {
    const config = cfg({ app: { name: 'example-app', kind: 'web' } });
    const a = renderProject({ config, recipe: loadRecipe('generic'), projectDir: dir, starterTests: false, templatesDir });
    assert.equal(existsSync(path.join(dir, 'tests')), false);
    assert.equal(a.written.some((f) => f.startsWith('tests/')), false);
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests', 'smoke.mjs'), 'mine\n');
    writeFileSync(path.join(dir, '.github', 'dependabot.yml'), 'version: 2 # mine\n');
    const b = renderProject({ config, recipe: loadRecipe('generic'), projectDir: dir, starterTests: true, templatesDir });
    assert.deepEqual(b.skipped, ['.github/dependabot.yml', 'tests/smoke.mjs']);
    assert.equal(readFileSync(path.join(dir, 'tests', 'smoke.mjs'), 'utf8'), 'mine\n');
    assert.equal(readFileSync(path.join(dir, '.github', 'dependabot.yml'), 'utf8'), 'version: 2 # mine\n', 'an existing dependabot.yml is kept');
    // owned files are overwritten
    writeFileSync(path.join(dir, 'RELEASING.md'), 'old\n');
    renderProject({ config, recipe: loadRecipe('generic'), projectDir: dir, starterTests: true, templatesDir });
    assert.equal(readFileSync(path.join(dir, 'RELEASING.md'), 'utf8'), '# Releasing example-app\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('renderProject tolerates a templates dir with missing subdirs', () => {
  const dir = tmp(); const tpl = tmp();
  try {
    writeFileSync(path.join(tpl, 'RELEASING.md'), 'x\n');
    const res = renderProject({ config: cfg(), recipe: loadRecipe('generic'), projectDir: dir, starterTests: true, templatesDir: tpl });
    assert.deepEqual(res.written, ['RELEASING.md']);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(tpl, { recursive: true, force: true }); }
});

test('dry-run writes nothing', () => {
  const dir = tmp();
  try {
    const res = renderProject({ config: cfg({ app: { name: 'example-app', kind: 'web' } }), recipe: loadRecipe('generic'), projectDir: dir, starterTests: true, dryRun: true, templatesDir });
    assert.equal(res.written.length, 5);
    assert.equal(existsSync(path.join(dir, 'RELEASING.md')), false);
    assert.equal(existsSync(path.join(dir, '.github')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI prints written/unfilled/skipped, exit 0 with unfilled; exit 2 on bad args and bad config', () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, 'ship-safely.json'), JSON.stringify({ version: 1, app: { name: 'example-app', kind: 'web' } }));
    const ok = spawnSync(process.execPath, [renderCli, '--project', dir, '--dry-run'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const out = JSON.parse(ok.stdout);
    assert.ok(Array.isArray(out.unfilled) && Array.isArray(out.skipped));
    assert.equal(existsSync(path.join(dir, '.github')), false);
    // Starter smoke and load tests are always offered, even when the project has tests of its own
    // (qa, stress and staging need them), but an existing file is never overwritten.
    cpSync(path.join(root, 'tests', 'fixtures', 'netlify-vite'), dir, { recursive: true });
    mkdirSync(path.join(dir, 'tests', 'smoke'), { recursive: true });
    writeFileSync(path.join(dir, 'tests', 'smoke', 'smoke.e2e.js'), '// mine\n');
    const withTests = JSON.parse(spawnSync(process.execPath, [renderCli, '--project', dir, '--dry-run'], { encoding: 'utf8' }).stdout);
    assert.ok(withTests.written.includes('tests/load/smoke.js'), withTests.written.join(', '));
    assert.ok(withTests.skipped.includes('tests/smoke/smoke.e2e.js'));
    assert.equal(readFileSync(path.join(dir, 'tests', 'smoke', 'smoke.e2e.js'), 'utf8'), '// mine\n');
    assert.equal(spawnSync(process.execPath, [renderCli], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [renderCli, '--project', dir, '--bogus'], { encoding: 'utf8' }).status, 2);
    writeFileSync(path.join(dir, 'ship-safely.json'), '{"app":{"kind":"nope"}}');
    const bad = spawnSync(process.execPath, [renderCli, '--project', dir], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /app\.kind/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI runs when invoked through a symlink/junction', (t) => {
  const dir = tmp(); const link = path.join(tmp(), 'link');
  try {
    try { symlinkSync(path.dirname(renderCli), link, 'junction'); } catch { t.skip('cannot create link'); return; }
    writeFileSync(path.join(dir, 'ship-safely.json'), JSON.stringify({ version: 1 }));
    const r = spawnSync(process.execPath, [path.join(link, 'render.mjs'), '--project', dir, '--dry-run'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout).written);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('multi-line value at a mid-line placeholder is an error naming the path', () => {
  assert.throws(() => renderTemplate('- run: {{commands.build}}\n', { commands: { build: 'a\nb' } }), /commands\.build/);
  assert.equal(renderTemplate('- run: {{commands.build}}\n', { commands: { build: 'a' } }).output, '- run: a\n');
});

test('renderProject names the template file for a mid-line multi-line value', () => {
  const dir = tmp(); const tpl = tmp();
  try {
    writeFileSync(path.join(tpl, 'RELEASING.md'), 'x: {{commands.build}}\n');
    assert.throws(() => renderProject({ config: cfg({ commands: { ...DEFAULTS.commands, build: 'a\nb' } }), recipe: loadRecipe('generic'), projectDir: dir, starterTests: false, templatesDir: tpl }), /RELEASING\.md.*commands\.build/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(tpl, { recursive: true, force: true }); }
});

test('malformed tokens are errors naming the token and line; GitHub expressions still pass', () => {
  for (const bad of ['{{ app.name }}', '{{#if a b}}', '{{/if }}', '{{foo-bar}}', '{{app.name']) {
    assert.throws(() => renderTemplate(`ok\n${bad}\n`, { app: { name: 'x' } }), (e) => e.message.includes('line 2') && e.message.includes(bad.slice(0, 8)), bad);
  }
  const t = 'a ${{ github.sha }} ${{secrets.X}}\n';
  assert.equal(renderTemplate(t, {}).output, t);
});

test('renderProject refuses to write through a symlink/junction, and dry-run reports it too', (t) => {
  for (const dryRun of [false, true]) {
    const dir = tmp(); const outside = tmp();
    try {
      try { symlinkSync(outside, path.join(dir, '.github'), 'junction'); } catch { t.skip('cannot create link'); return; }
      const args = { config: cfg({ app: { name: 'example-app', kind: 'web' } }), recipe: loadRecipe('generic'), projectDir: dir, starterTests: false, templatesDir, dryRun };
      assert.throws(() => renderProject(args), /\.github.*symlink or junction/);
      assert.deepEqual(readdirSync(outside), []);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  }
});
