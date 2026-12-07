import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { health } from '../src/health.mjs';
import { commit as trackedCommit } from '../src/build-info.mjs';
import { builtCommit, buildInfo } from '../scripts/build.mjs';

const SHA = 'a'.repeat(40);

test('health reports the commit the build recorded', () => {
  assert.deepEqual(health({}, SHA), { ok: true, commit: SHA });
  // A prebuilt deploy has no commit variable at run time, but the recorded commit wins anyway.
  assert.deepEqual(health({ COMMIT_REF: 'b'.repeat(40) }, SHA), { ok: true, commit: SHA });
});

test('health falls back to the commit variables when the build recorded none', () => {
  assert.deepEqual(health({ COMMIT_REF: 'abc123' }, ''), { ok: true, commit: 'abc123' });
  assert.deepEqual(health({ DEPLOY_SHA: 'def456' }, ''), { ok: true, commit: 'def456' });
});

test('health leaves the commit out when none is known', () => {
  assert.deepEqual(health({}, ''), { ok: true });
  assert.deepEqual(health({}, 'local'), { ok: true }, 'only a full commit id counts');
});

test('the committed build info knows no commit, so a plain checkout reports none', (t) => {
  // Read the committed file, not the working copy: a CI build may have written a commit into it.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const shown = spawnSync('git', ['show', 'HEAD:./src/build-info.mjs'], { cwd: path.join(here, '..'), encoding: 'utf8' });
  if (shown.status !== 0) return t.skip('not a git checkout');
  assert.match(shown.stdout, /^export const commit = '';$/m);
});

test('health with no variables reports what the imported build info holds', () => {
  // Empty in a plain checkout; the built commit after `CI=true npm run build`.
  assert.deepEqual(health({}), /^[0-9a-f]{40}$/.test(trackedCommit) ? { ok: true, commit: trackedCommit } : { ok: true });
});

test('the build rewrites build-info.mjs only on CI', () => {
  // A copy outside any git checkout, so no commit is known there.
  const dir = mkdtempSync(path.join(tmpdir(), 'demo-build-'));
  const here = path.dirname(fileURLToPath(import.meta.url));
  cpSync(path.join(here, '..', 'src'), path.join(dir, 'src'), { recursive: true });
  cpSync(path.join(here, '..', 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  const info = path.join(dir, 'src', 'build-info.mjs');
  const tracked = readFileSync(info, 'utf8');
  const build = (env) => spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '', GIT_CEILING_DIRECTORIES: path.dirname(dir), ...env } });
  let r = build({});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(info, 'utf8'), tracked, 'a local build leaves the tracked file as it is');
  assert.ok(existsSync(path.join(dir, 'dist', 'index.html')), 'and still builds the site');
  r = build({ CI: 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(info, 'utf8'), buildInfo(''), 'on CI with no git checkout: written, with no commit');
});

test('the build records the checked-out commit only when it is a full commit id', () => {
  assert.equal(builtCommit(() => `${SHA}\n`), SHA);
  assert.equal(builtCommit(() => 'not a commit\n'), '');
  assert.equal(builtCommit(() => { throw new Error('not a git repository'); }), '');
  assert.equal(buildInfo(SHA), `// Written by scripts/build.mjs on CI: the commit this build was made from.\nexport const commit = "${SHA}";\n`);
});
