import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  checkRelease,
  requiredChecksFor,
  createGhClient,
  stagingWorkflowProblem,
  main,
  selectReleases,
  canaryWidenProblem,
} from '../skills/ship-safely/templates/ci-scripts/release-gate.mjs';
import { parse as parseYaml } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'skills', 'ship-safely', 'templates', 'ci-scripts', 'release-gate.mjs');

const SHA = 'a'.repeat(40);
const WEB = { app: { kind: 'web' }, stress: { enabled: false } };
const TAG_SHA = 't'.repeat(40);
const STAGING_WF = '.github/workflows/deploy-staging.yml';
// The real template, so the gate is checked against what ship-safely actually writes.
const STAGING_TEMPLATE = fs.readFileSync(path.join(root, 'skills', 'ship-safely', 'templates', 'workflows', 'deploy-staging.yml'), 'utf8');
// The template without its {{#if}} / {{/if}} lines, which the renderer removes (every branch kept).
// tests/workflows.test.mjs checks the real rendered file for every fixture.
const STAGING_TEXT = STAGING_TEMPLATE.replace(/^\{\{[#/][^\n]*\}\}\r?\n/gm, '');
const GITHUB_DIR = { path: '.github', type: 'tree', sha: '9'.repeat(40) };
const tree = (...entries) => ({ truncated: false, tree: [{ path: 'src', type: 'tree', sha: '5'.repeat(40) }, ...entries] });

function pr(over = {}) {
  return {
    number: 7, merged: true, mergedAt: '2026-01-01T00:00:00Z', state: 'closed', labels: ['staging-verified'],
    baseRef: 'main', headRef: 'feature/x', headSha: 'b'.repeat(40), fromFork: false, ...over,
  };
}

/** A fake gh. `prs` maps commit sha -> PR list; `checks` maps head sha -> { name: 'success'|'failure'|'missing' }. */
function fakeGh(over = {}) {
  const prs = over.prs ?? { [SHA]: [pr()] };
  const checks = over.checks ?? {};
  return {
    defaultBranch: async () => 'main',
    pullsForCommit: async (s) => prs[s] ?? [],
    checksPassed: async (s, names) =>
      names.map((name) => {
        const v = (checks[s] ?? { ci: 'success', security: 'success', qa: 'success', stress: 'success' })[name] ?? 'missing';
        return { name, passed: v === 'success', state: v === 'success' ? 'passed' : v === 'missing' ? 'missing' : 'failed' };
      }),
    commitsBetween: async () => [SHA],
    filesChanged: async () => ({ files: ['src/app.js'], complete: true }),
    isAncestor: async () => true,
    headOf: async () => SHA,
    signoff: async () => ({ at: '2026-01-02T00:00:00Z', actor: 'dev' }),
    fullSha: async (s) => s,
    rootTree: async () => tree(GITHUB_DIR),
    stagingRun: async () => ({ conclusion: 'success', updatedAt: '2026-01-01T12:00:00Z' }),
    fileAt: async (ref, p) => (p === 'ship-safely.json' ? JSON.stringify(WEB) : p === STAGING_WF ? STAGING_TEXT : null),
    tagCommit: async () => 't'.repeat(40),
    mergeBase: async () => 't'.repeat(40),
    ...over.methods,
  };
}

test('passes a verified single PR', async () => {
  const r = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh(), config: WEB });
  assert.deepEqual({ ok: r.ok, reasons: r.reasons }, { ok: true, reasons: [] });
  assert.deepEqual(r.signoffs, [{ pr: 7, actor: 'dev' }]);
});

test('refuses a direct push with no PR', async () => {
  const r = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ prs: {} }), config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /no merged pull request/);
});

test('refuses a PR that merged into another branch, or two merged PRs', async () => {
  let r = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ prs: { [SHA]: [pr({ baseRef: 'develop' })] } }), config: WEB });
  assert.match(r.reasons.join('\n'), /no merged pull request into main/);
  r = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ prs: { [SHA]: [pr(), pr({ number: 8 })] } }), config: WEB });
  assert.match(r.reasons.join('\n'), /more than one merged pull request.*#7.*#8/);
});

test('refuses a PR without staging-verified', async () => {
  const r = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ prs: { [SHA]: [pr({ labels: ['bug'] })] } }), config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /PR #7.*staging-verified/);
});

test('refuses when a required check failed or did not run', async () => {
  const gh = fakeGh({ checks: { ['b'.repeat(40)]: { ci: 'success', security: 'failure' } } });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.equal(r.ok, false);
  const text = r.reasons.join('\n');
  assert.match(text, /required check security did not pass on PR #7/);
  assert.match(text, /required check qa did not run on PR #7/);
});

test('refuses when main has moved past the sha', async () => {
  const gh = fakeGh({ methods: { headOf: async () => 'c'.repeat(40) } });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /main has unverified commits after this one/);
});

test('refuses a sha that is not on the default branch', async () => {
  const gh = fakeGh({ methods: { isAncestor: async () => false } });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.match(r.reasons.join('\n'), /is not on main/);
});

test('an abbreviated sha still matches the branch head', async () => {
  const r = await checkRelease({ sha: SHA.slice(0, 7), mode: 'single', gh: fakeGh({ prs: { [SHA.slice(0, 7)]: [pr()] }, methods: { commitsBetween: async () => [SHA.slice(0, 7)] } }), config: WEB });
  assert.equal(r.ok, true);
});

test('batch refuses if any PR since the tag is unverified', async () => {
  const c1 = '1'.repeat(40), c2 = '2'.repeat(40);
  const gh = fakeGh({
    prs: { [c1]: [pr({ number: 1, headSha: 'd'.repeat(40) })], [c2]: [pr({ number: 2, labels: [], headSha: 'e'.repeat(40) })] },
    methods: { commitsBetween: async () => [c1, c2], headOf: async () => c2 },
    checks: {},
  });
  const r = await checkRelease({ sha: c2, mode: 'batch', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, false);
  const text = r.reasons.join('\n');
  assert.match(text, /PR #2.*staging-verified/);
  assert.doesNotMatch(text, /PR #1/);
});

test('batch passes when every commit is verified, and refuses a commit with no PR', async () => {
  const c1 = '1'.repeat(40), c2 = '2'.repeat(40);
  const base = {
    prs: { [c1]: [pr({ number: 1 })], [c2]: [pr({ number: 2, headSha: 'e'.repeat(40) })] },
    methods: { commitsBetween: async () => [c1, c2], headOf: async () => c2 },
  };
  let r = await checkRelease({ sha: c2, mode: 'batch', lastTag: 'v1.0.0', gh: fakeGh(base), config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
  r = await checkRelease({ sha: c2, mode: 'batch', lastTag: 'v1.0.0', gh: fakeGh({ ...base, prs: { [c2]: [pr({ number: 2 })] } }), config: WEB });
  assert.match(r.reasons.join('\n'), /Commit 1111111 .*no merged pull request/);
});

test('batch with no last tag refuses more than 100 commits, and refuses an empty range', async () => {
  const many = Array.from({ length: 101 }, (_, i) => String(i).padStart(40, '0'));
  let r = await checkRelease({ sha: SHA, mode: 'batch', gh: fakeGh({ methods: { commitsBetween: async () => many } }), config: WEB });
  assert.match(r.reasons.join('\n'), /make the one-time baseline release first/);
  r = await checkRelease({ sha: SHA, mode: 'batch', lastTag: 'v1.0.0', gh: fakeGh({ methods: { commitsBetween: async () => [] } }), config: WEB });
  assert.match(r.reasons.join('\n'), /nothing new to release/);
});

const hotfixPr = (over = {}) => pr({ merged: false, state: 'open', headRef: 'hotfix/oops', headSha: SHA, ...over });

test('hotfix passes from the last tag without qa or stress', async () => {
  const gh = fakeGh({ prs: { [SHA]: [hotfixPr()] }, checks: { [SHA]: { ci: 'success', security: 'success' } } });
  const asked = [];
  const real = gh.checksPassed;
  gh.checksPassed = async (s, names, opts) => { asked.push(opts ?? null); return real(s, names); };
  const r = await checkRelease({ sha: SHA, mode: 'hotfix', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
  assert.deepEqual(asked, [{ hotfixPush: true }], 'a hotfix counts only the runs of its own commit, from the hotfix branch');
  asked.length = 0;
  const normal = fakeGh();
  normal.checksPassed = async (s, names, opts) => { asked.push(opts ?? null); return real(s, names); };
  const single = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh: normal, config: WEB });
  assert.equal(single.ok, true, single.reasons.join('\n'));
  assert.ok(asked.length > 0 && asked.every((o) => o === null || o.hotfixPush !== true), 'a normal release counts the pull request runs');
});

test('hotfix refuses when not based on the last tag', async () => {
  const gh = fakeGh({ prs: { [SHA]: [hotfixPr()] }, methods: { mergeBase: async () => 'f'.repeat(40) }, checks: { [SHA]: { ci: 'success', security: 'success' } } });
  const r = await checkRelease({ sha: SHA, mode: 'hotfix', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /not based on the last release v1\.0\.0/);
});

test('hotfix needs a last tag, an open hotfix/ PR at its head, same-repo, and the label', async () => {
  const checks = { [SHA]: { ci: 'success', security: 'success' } };
  let r = await checkRelease({ sha: SHA, mode: 'hotfix', gh: fakeGh({ prs: { [SHA]: [hotfixPr()] }, checks }), config: WEB });
  assert.match(r.reasons.join('\n'), /no earlier release.*hotfix/);
  for (const [bad, re] of [
    [hotfixPr({ headRef: 'feature/x' }), /open pull request from a hotfix\/ branch/],
    [hotfixPr({ state: 'closed', merged: true }), /open pull request from a hotfix\/ branch/],
    [hotfixPr({ headSha: 'c'.repeat(40) }), /open pull request from a hotfix\/ branch/],
    [hotfixPr({ fromFork: true }), /open pull request from a hotfix\/ branch/],
    [hotfixPr({ labels: [] }), /PR #7.*staging-verified/],
  ]) {
    r = await checkRelease({ sha: SHA, mode: 'hotfix', lastTag: 'v1.0.0', gh: fakeGh({ prs: { [SHA]: [bad] }, checks }), config: WEB });
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('\n'), re);
  }
});

test('reports every reason, not just the first', async () => {
  const gh = fakeGh({
    prs: { [SHA]: [pr({ labels: [] })] },
    checks: { ['b'.repeat(40)]: { ci: 'failure', security: 'success', qa: 'success', stress: 'success' } },
    methods: { headOf: async () => 'c'.repeat(40) },
  });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.equal(r.ok, false);
  assert.equal(r.reasons.length, 3);
});

test('an API error becomes a refusal, never a pass', async () => {
  const gh = fakeGh({ methods: { defaultBranch: async () => { throw new Error('boom'); } } });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /boom/);
});

test('required checks follow ship-safely.json and fail closed', () => {
  assert.deepEqual(requiredChecksFor({ app: { kind: 'web' }, stress: { enabled: true } }), ['ci', 'security', 'qa', 'stress']);
  for (const c of [{ app: { kind: 'web' } }, { app: { kind: 'web' }, stress: {} }, { app: { kind: 'server' }, stress: { enabled: 'false' } }, { app: { kind: 'web' }, stress: { enabled: 0 } }]) {
    assert.deepEqual(requiredChecksFor(c), ['ci', 'security', 'qa', 'stress'], JSON.stringify(c));
  }
  assert.deepEqual(requiredChecksFor({ app: { kind: 'server' }, stress: { enabled: false } }), ['ci', 'security', 'qa']);
  assert.deepEqual(requiredChecksFor({ app: { kind: 'mobile-ota' }, stress: { enabled: true } }), ['ci', 'security']);
  assert.deepEqual(requiredChecksFor({ app: { kind: 'mobile-store' } }), ['ci', 'security']);
  for (const bad of [null, undefined, {}, { app: {} }, { app: { kind: 'nonsense' } }, 'x']) {
    assert.deepEqual(requiredChecksFor(bad), ['ci', 'security', 'qa', 'stress']);
  }
});

test('a missing config requires all four checks', async () => {
  const gh = fakeGh({ checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } } });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: null });
  assert.match(r.reasons.join('\n'), /required check stress did not run/);
});

test('single refuses when other PRs rode along since the last release', async () => {
  const other = 'd'.repeat(40);
  const gh = fakeGh({ prs: { [SHA]: [pr()], [other]: [pr({ number: 3, headSha: 'e'.repeat(40) })] }, methods: { commitsBetween: async () => [other, SHA] } });
  const r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /contains other changes \(PR #3, commit ddddddd\); release them one at a time \(batch mode is only for release\.batching true/);
  assert.doesNotMatch(r.reasons.join('\n'), /or use batch mode/, 'batch is not offered when batching is off');
  // Only a project that opted into batching is pointed at batch mode.
  const r2 = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: { ...WEB, release: { batching: true } } });
  assert.match(r2.reasons.join('\n'), /release them one at a time \(or use batch mode\)/);
});

test('batch mode while release.batching is off passes with a warning', async () => {
  const c1 = '1'.repeat(40);
  const gh = fakeGh({ prs: { [c1]: [pr({ number: 1 })] }, methods: { commitsBetween: async () => [c1], headOf: async () => c1 } });
  let r = await checkRelease({ sha: c1, mode: 'batch', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
  assert.match(r.warnings.join('\n'), /Batch mode is being used although release\.batching is not true/);
  r = await checkRelease({ sha: c1, mode: 'batch', lastTag: 'v1.0.0', gh, config: { ...WEB, release: { batching: true } } });
  assert.deepEqual(r.warnings, []);
  r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh: fakeGh(), config: WEB });
  assert.deepEqual(r.warnings, [], 'single mode never warns about batching');
});

test('single and batch refuse when the live release is not in the commit history', async () => {
  // The live release is a hotfix tag on its own branch; main does not contain it yet.
  const asked = [];
  const isAncestor = async (a, b) => { asked.push([a, b]); return a !== TAG_SHA; };
  for (const mode of ['single', 'batch']) {
    asked.length = 0;
    const r = await checkRelease({ sha: SHA, mode, lastTag: 'v1.0.1', gh: fakeGh({ methods: { isAncestor } }), config: WEB });
    assert.equal(r.ok, false, mode);
    assert.match(r.reasons.join('\n'), /The live release v1\.0\.1 is not in this commit's history; merge the hotfix branch back into main with a merge commit/, mode);
    assert.match(r.reasons.join('\n'), /squash-merged already, open a pull request from a branch made from v1\.0\.1/, `${mode}: the way out after a squash merge`);
    assert.ok(asked.some(([a, b]) => a === TAG_SHA && b === SHA), `${mode}: asks whether the tag commit is an ancestor of the sha`);
  }
  // In the history: passes.
  const r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.1', gh: fakeGh(), config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
  // No last tag: nothing to compare with.
  const first = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ methods: { isAncestor } }), config: WEB });
  assert.equal(first.ok, true, first.reasons.join('\n'));
});

test('a release that changes workflow files passes with a loud warning naming them', async () => {
  const files = ['src/a.js', '.github/workflows/ci.yml', '.github/workflows/deploy-production.yml', '.github/ship-safely/release-gate.mjs'];
  let r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh: fakeGh({ methods: { filesChanged: async () => ({ files, complete: true }) } }), config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /changes workflow files since v1\.0\.0: \.github\/workflows\/ci\.yml, \.github\/workflows\/deploy-production\.yml\./);
  assert.doesNotMatch(r.warnings[0], /src\/a\.js|release-gate/);
  r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh: fakeGh(), config: WEB });
  assert.deepEqual(r.warnings, [], 'no workflow change, no warning');
  r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh: fakeGh({ methods: { filesChanged: async () => ({ files: ['a'], complete: false }) } }), config: WEB });
  assert.match(r.warnings.join('\n'), /listed only the first 1 changed files/);
});

test('single refuses a commit with no PR in the range, and accepts a merge commit plus its own PR commits', async () => {
  const stray = 'd'.repeat(40);
  let gh = fakeGh({ methods: { commitsBetween: async () => [stray, SHA] } });
  let r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: WEB });
  assert.match(r.reasons.join('\n'), /commit ddddddd has no pull request/);
  const own = '1'.repeat(40);
  gh = fakeGh({ prs: { [SHA]: [pr()], [own]: [pr()] }, methods: { commitsBetween: async () => [own, SHA] } });
  r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
});

test('a first single release with other history is refused with advice', async () => {
  const other = 'd'.repeat(40);
  const gh = fakeGh({ methods: { commitsBetween: async () => [other, SHA] } });
  const r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.match(r.reasons.join('\n'), /no earlier release.*make the baseline release first with deploy-production.yml in baseline mode.*batch/);
  const many = Array.from({ length: 101 }, (_, i) => String(i).padStart(40, '0'));
  const r2 = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ methods: { commitsBetween: async () => many } }), config: WEB });
  assert.match(r2.reasons.join('\n'), /make the one-time baseline release first/);
});

test('a long history with no trusted release points to the one-time baseline release, and nothing else', async () => {
  const many = Array.from({ length: 101 }, (_, i) => String(i).padStart(40, '0'));
  for (const mode of ['single', 'batch']) {
    const r = await checkRelease({ sha: SHA, mode, gh: fakeGh({ methods: { commitsBetween: async () => many, defaultBranch: async () => 'trunk', headOf: async () => SHA } }), config: WEB });
    const reason = r.reasons.find((x) => /more than 100 commits/.test(x));
    assert.ok(reason, `${mode}: ${r.reasons.join('\n')}`);
    assert.ok(reason.includes('gh workflow run deploy-production.yml --ref trunk -f mode=baseline -f rollout=full'), `${mode}: the exact command, on the default branch: ${reason}`);
    assert.match(reason, /repository admin/, `${mode}: who runs it`);
    assert.match(reason, /Confirm production already runs the head of trunk, then/, `${mode}: what to confirm first`);
    // The workflow has no last-tag input, and single mode is what was just refused.
    assert.doesNotMatch(reason, /--last-tag|last_tag|single/, `${mode}: no advice the workflow cannot follow: ${reason}`);
  }
});

test('sign-off must follow the staging deploy of the exact sha (single and hotfix)', async () => {
  const hotChecks = { [SHA]: { ci: 'success', security: 'success' } };
  const cases = [
    ['single', () => ({ prs: undefined, lastTag: undefined })],
    ['hotfix', () => ({ prs: { [SHA]: [hotfixPr()] }, checks: hotChecks, lastTag: 'v1.0.0' })],
  ];
  for (const [mode, mk] of cases) {
    const base = mk();
    const run = (methods) => checkRelease({ sha: SHA, mode, lastTag: base.lastTag, gh: fakeGh({ prs: base.prs, checks: base.checks, methods }), config: WEB });
    let r = await run({});
    assert.equal(r.ok, true, mode + ': ' + r.reasons.join('\n'));
    r = await run({ signoff: async () => ({ at: '2026-01-01T11:00:00Z', actor: 'dev' }) });
    assert.match(r.reasons.join('\n'), /label on PR #7 was added before the latest staging deploy/, mode + ' label before staging run');
    r = await run({ signoff: async () => ({ at: '2026-01-01T12:00:00Z', actor: 'dev' }) });
    assert.match(r.reasons.join('\n'), /added before the latest staging deploy/, mode + ' same instant is not after');
    r = await run({ stagingRun: async () => ({ conclusion: 'failure', updatedAt: '2025-01-01T00:00:00Z' }) });
    assert.match(r.reasons.join('\n'), /was never deployed to staging successfully \(the latest staging deploy failure\)/, mode + ' failed run');
    r = await run({ stagingRun: async () => null });
    assert.match(r.reasons.join('\n'), /aaaaaaa was never deployed to staging successfully\./, mode + ' no run');
    r = await run({ stagingRun: async () => ({ conclusion: null, updatedAt: '2026-01-01T12:00:00Z' }) });
    assert.match(r.reasons.join('\n'), /has not finished/, mode + ' in progress');
    // A re-run in progress: GitHub keeps no conclusion for it, but even a stale one must not pass.
    r = await run({ stagingRun: async () => ({ conclusion: 'success', status: 'in_progress', updatedAt: '2026-01-01T12:00:00Z' }) });
    assert.match(r.reasons.join('\n'), /has not finished/, mode + ' attempt in progress');
    r = await run({ stagingRun: async () => ({ conclusion: 'success', status: 'completed', updatedAt: '2026-01-01T12:00:00Z' }) });
    assert.equal(r.ok, true, mode + ' completed: ' + r.reasons.join('\n'));
  }
});

test('a label with no recorded actor is refused', async () => {
  const r = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ methods: { signoff: async () => null } }), config: WEB });
  assert.match(r.reasons.join('\n'), /no record of who added it/);
});

test('the staging deploy is looked up for the full sha of the release', async () => {
  const seen = [];
  const gh = fakeGh({ prs: { [SHA.slice(0, 7)]: [pr()] }, methods: {
    commitsBetween: async () => [SHA.slice(0, 7)],
    fullSha: async () => SHA,
    stagingRun: async (s) => { seen.push(s); return { conclusion: 'success', updatedAt: '2026-01-01T12:00:00Z' }; },
  } });
  await checkRelease({ sha: SHA.slice(0, 7), mode: 'single', gh, config: WEB });
  assert.deepEqual(seen, [SHA]);
});

test('required checks are the union of the last release config and the released config', async () => {
  const strict = JSON.stringify({ app: { kind: 'web' }, stress: { enabled: true } });
  const lax = { app: { kind: 'mobile-ota' } };
  // the release drops stress for itself, the last tag required it
  let gh = fakeGh({ methods: { fileAt: async () => strict }, checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } } });
  let r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: WEB });
  assert.match(r.reasons.join('\n'), /required check stress did not run/);
  // the last tag was lax but the released config is strict
  gh = fakeGh({ methods: { fileAt: async () => JSON.stringify(lax) }, checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } } });
  r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: JSON.parse(strict) });
  assert.match(r.reasons.join('\n'), /required check stress did not run/);
  // the old config is read at the tag itself (refs/tags/..., never a same-named branch)
  const asked = [];
  gh = fakeGh({ methods: { fileAt: async (ref, p) => { asked.push([ref, p]); return strict; } }, checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } } });
  await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: WEB });
  assert.deepEqual(asked, [['refs/tags/v1.0.0', 'ship-safely.json']]);
  // no config at the tag requires all four
  gh = fakeGh({ methods: { fileAt: async () => null }, checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } } });
  r = await checkRelease({ sha: SHA, mode: 'single', lastTag: 'v1.0.0', gh, config: WEB });
  assert.match(r.reasons.join('\n'), /required check stress did not run/);
  // no last tag: only the released config counts
  gh = fakeGh({ checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } } });
  r = await checkRelease({ sha: SHA, mode: 'single', gh, config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
});

// ---- the real client, with an injected fetch ----

function fakeFetch(routes, log = []) {
  return async (url, init) => {
    log.push({ url: String(url), init });
    const u = new URL(url);
    const key = u.pathname + u.search;
    const hit = routes[key];
    if (!hit) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    const { status = 200, body, link } = typeof hit === 'function' ? hit() : hit;
    return new Response(JSON.stringify(body), { status, headers: link ? { link } : {} });
  };
}

const client = (routes, log) =>
  createGhClient({ token: 'tok', repo: 'example-org/example-app', fetchImpl: fakeFetch(routes, log), apiUrl: 'https://api.example.test' });
const P = '/repos/example-org/example-app';

test('client sends auth headers and follows pagination', async () => {
  const log = [];
  const gh = client({
    [`${P}/commits?sha=${SHA}&per_page=100`]: { body: [{ sha: '1' }, { sha: '2' }], link: `<https://api.example.test${P}/commits?sha=${SHA}&per_page=100&page=2>; rel="next"` },
    [`${P}/commits?sha=${SHA}&per_page=100&page=2`]: { body: [{ sha: '3' }] },
  }, log);
  assert.deepEqual(await gh.commitsBetween(null, SHA), ['1', '2', '3']);
  assert.equal(log[0].init.headers.authorization, 'Bearer tok');
  assert.match(log[0].init.headers.accept, /github/);
  assert.ok(log[0].init.headers['x-github-api-version']);
});

test('client never follows a next link to another host', async () => {
  const log = [];
  const gh = client({
    [`${P}/commits?sha=${SHA}&per_page=100`]: { body: [{ sha: '1' }], link: '<https://evil.example.test/steal>; rel="next"' },
  }, log);
  await assert.rejects(gh.commitsBetween(null, SHA), /other host/);
  assert.equal(log.length, 1);
});

test('client turns a non-2xx answer into a clear error', async () => {
  const gh = client({});
  await assert.rejects(gh.defaultBranch(), /GitHub answered 404.*Not Found/);
});

test('client builds PR shapes from the commit pulls endpoint', async () => {
  const gh = client({
    [`${P}/commits/${SHA}/pulls?per_page=100`]: {
      body: [{
        number: 5, state: 'closed', merged_at: '2026-01-01T00:00:00Z', labels: [{ name: 'staging-verified' }],
        base: { ref: 'main', repo: { full_name: 'example-org/example-app' } },
        head: { ref: 'feature/a', sha: 'b'.repeat(40), repo: { full_name: 'example-org/example-app' } },
      }, {
        number: 6, state: 'open', merged_at: null, labels: [],
        base: { ref: 'main', repo: { full_name: 'example-org/example-app' } },
        head: { ref: 'hotfix/z', sha: SHA, repo: { full_name: 'someone/fork' } },
      }],
    },
  });
  const [a, b] = await gh.pullsForCommit(SHA);
  assert.deepEqual(a, { number: 5, merged: true, mergedAt: '2026-01-01T00:00:00Z', state: 'closed', labels: ['staging-verified'], baseRef: 'main', headRef: 'feature/a', headSha: 'b'.repeat(40), fromFork: false });
  assert.equal(b.merged, false);
  assert.equal(b.state, 'open');
  assert.equal(b.fromFork, true);
});

// Workflow runs for SHA: by default one successful pull_request run of ci.yml (check suite 100).
const wfRun = (over = {}) => ({ id: 1, path: '.github/workflows/ci.yml', event: 'pull_request', head_branch: 'feature/x', head_sha: SHA, conclusion: 'success', check_suite_id: 100, ...over });
function checkClient(runs, statuses, workflowRuns = [wfRun()]) {
  return client({
    [`${P}/commits/${SHA}/check-runs?per_page=100`]: { body: { check_runs: runs } },
    [`${P}/commits/${SHA}/statuses?per_page=100`]: { body: statuses },
    [`${P}/actions/runs?head_sha=${SHA}&per_page=100`]: { body: { workflow_runs: workflowRuns } },
  });
}
const actions = { slug: 'github-actions' };
const run = (id, name, conclusion, at, app = actions, suite = 100) => ({ id, name, conclusion, app, started_at: at, completed_at: at, check_suite: { id: suite } });
const verdict = async (runs, statuses, name = 'ci', workflowRuns) => (await checkClient(runs, statuses, workflowRuns).checksPassed(SHA, [name]))[0];

test('a check counts only from its own workflow file, started by a pull request or a hotfix push', async () => {
  const ok = run(1, 'ci', 'success', '2026-01-01T00:00:01Z');
  assert.equal((await verdict([ok], [])).passed, true, 'control: the real ci.yml on a pull request');
  // A job named ci in another workflow file (the spoof): never counts.
  let r = await verdict([ok], [], 'ci', [wfRun({ path: '.github/workflows/evil.yml' })]);
  assert.equal(r.passed, false, 'job named ci in evil.yml');
  assert.equal(r.state, 'missing');
  assert.equal((await verdict([ok], [], 'ci', [wfRun({ path: '.github/workflows/ci.yml.bak' })])).passed, false, 'similar file name');
  assert.equal((await verdict([ok], [], 'ci', [wfRun({ path: 'other/.github/workflows/ci.yml' })])).passed, false, 'path prefix');
  // The real file at a ref suffix (reusable or dynamic runs report path@ref) still counts.
  assert.equal((await verdict([ok], [], 'ci', [wfRun({ path: '.github/workflows/ci.yml@refs/heads/feature/x' })])).passed, true, '@ref stripped');
  // The check run must belong to that workflow run's check suite.
  assert.equal((await verdict([run(1, 'ci', 'success', '2026-01-01T00:00:01Z', actions, 999)], [])).passed, false, 'check run from another suite');
  assert.equal((await verdict([{ ...ok, check_suite: undefined }], [])).passed, false, 'check run with no suite');
  // Events: pull_request, or push on hotfix/ only.
  assert.equal((await verdict([ok], [], 'ci', [wfRun({ event: 'push', head_branch: 'hotfix/login' })])).passed, true, 'push on a hotfix branch');
  for (const [event, branch] of [['push', 'main'], ['push', 'feature/hotfix/x'], ['workflow_dispatch', 'hotfix/login'], ['schedule', 'main'], ['pull_request_target', 'feature/x']]) {
    assert.equal((await verdict([ok], [], 'ci', [wfRun({ event, head_branch: branch })])).passed, false, `${event} on ${branch}`);
  }
  // A hand run of security.yml does not count.
  const sec = run(2, 'security', 'success', '2026-01-01T00:00:01Z', actions, 200);
  assert.equal((await verdict([sec], [], 'security', [wfRun({ path: '.github/workflows/security.yml', event: 'workflow_dispatch', head_branch: 'main', check_suite_id: 200 })])).passed, false);
  assert.equal((await verdict([sec], [], 'security', [wfRun({ path: '.github/workflows/security.yml', check_suite_id: 200 })])).passed, true);
  // The workflow run itself must have succeeded.
  assert.equal((await verdict([ok], [], 'ci', [wfRun({ conclusion: null })])).passed, false, 'run still going');
});

test('any failed run of the workflow for the commit fails the check, whatever else passed', async () => {
  const ok = run(1, 'ci', 'success', '2026-01-01T00:00:09Z');
  for (const conclusion of ['failure', 'timed_out', 'startup_failure']) {
    // An older run of the same file (any event, even a hand run) failed; a newer one passed.
    const r = await verdict([ok], [], 'ci', [wfRun(), wfRun({ id: 2, event: 'workflow_dispatch', conclusion, check_suite_id: 101 })]);
    assert.equal(r.passed, false, conclusion);
    assert.equal(r.state, 'failed', conclusion);
  }
  // A failed run of ANOTHER file does not affect ci.
  assert.equal((await verdict([ok], [], 'ci', [wfRun(), wfRun({ id: 2, path: '.github/workflows/qa.yml', conclusion: 'failure', check_suite_id: 101 })])).passed, true);
  // A run for another commit (the API filter is not trusted alone) is ignored.
  assert.equal((await verdict([ok], [], 'ci', [wfRun(), wfRun({ id: 2, head_sha: 'c'.repeat(40), conclusion: 'failure', check_suite_id: 101 })])).passed, true);
});

test('a hotfix counts only its push runs: the pull request run tests it merged with main', async () => {
  const push = wfRun({ event: 'push', head_branch: 'hotfix/login', check_suite_id: 100 });
  const prRun = (conclusion) => wfRun({ id: 2, event: 'pull_request', head_branch: 'hotfix/login', conclusion, check_suite_id: 101 });
  const pushOk = run(1, 'ci', 'success', '2026-01-01T00:00:01Z', actions, 100);
  const prFailed = run(2, 'ci', 'failure', '2026-01-01T00:00:09Z', actions, 101);
  const hot = async (runs, workflowRuns) => (await checkClient(runs, [], workflowRuns).checksPassed(SHA, ['ci'], { hotfixPush: true }))[0];
  // Only the merge with main fails (a change waiting on main): the hotfix itself passed.
  assert.equal((await hot([pushOk, prFailed], [push, prRun('failure')])).passed, true);
  assert.equal((await verdict([pushOk, prFailed], [], 'ci', [push, prRun('failure')])).passed, false, 'a normal release still fails on it');
  // A pull request run alone does not count for a hotfix.
  const r = await hot([run(2, 'ci', 'success', '2026-01-01T00:00:09Z', actions, 101)], [prRun('success')]);
  assert.equal(r.passed, false);
  assert.equal(r.state, 'missing');
  // The push run failed: refused.
  assert.equal((await hot([run(1, 'ci', 'failure', '2026-01-01T00:00:01Z', actions, 100)], [wfRun({ event: 'push', head_branch: 'hotfix/login', conclusion: 'failure', check_suite_id: 100 })])).passed, false);
  // A push to another branch is not a hotfix run.
  assert.equal((await hot([pushOk], [wfRun({ event: 'push', head_branch: 'main', check_suite_id: 100 })])).passed, false);
  // A failure from anywhere but a pull request run still fails it (fail closed).
  assert.equal((await hot([pushOk, run(3, 'ci', 'failure', '2026-01-01T00:00:09Z', { slug: 'x' }, 555)], [push])).passed, false);
  assert.equal((await checkClient([pushOk], [{ context: 'ci', state: 'failure', created_at: '2026-01-01T00:00:09Z' }], [push]).checksPassed(SHA, ['ci'], { hotfixPush: true }))[0].passed, false);
});

test('client lists the changed files between a tag and a commit', async () => {
  const many = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
  let gh = client({
    [`${P}/git/ref/tags/v1.0.0`]: { body: { object: { type: 'commit', sha: TAG_SHA } } },
    [`${P}/compare/${TAG_SHA}...${SHA}?per_page=1`]: { body: { files: [{ filename: '.github/workflows/ci.yml' }, { filename: 'a.js' }] } },
  });
  assert.deepEqual(await gh.filesChanged('v1.0.0', SHA), { files: ['.github/workflows/ci.yml', 'a.js'], complete: true });
  gh = client({
    [`${P}/git/ref/tags/v1.0.0`]: { body: { object: { type: 'commit', sha: TAG_SHA } } },
    [`${P}/compare/${TAG_SHA}...${SHA}?per_page=1`]: { body: { files: many } },
  });
  assert.equal((await gh.filesChanged('v1.0.0', SHA)).complete, false, 'GitHub stops at 300 files');
});

test('a check passes only on a github-actions run that succeeded', async () => {
  assert.equal((await verdict([run(1, 'ci', 'success', '2026-01-01T00:00:01Z')], [])).passed, true);
  assert.equal((await verdict([run(1, 'ci', 'failure', '2026-01-01T00:00:01Z')], [])).passed, false);
  assert.equal((await verdict([run(1, 'ci', null, '2026-01-01T00:00:01Z')], [])).passed, false);
});

test('a commit status alone never passes a check', async () => {
  const r = await verdict([], [{ context: 'ci', state: 'success', created_at: '2026-01-01T00:00:01Z' }]);
  assert.equal(r.passed, false);
  assert.equal(r.state, 'missing');
});

test('a check run from another app never passes a check', async () => {
  const r = await verdict([run(1, 'ci', 'success', '2026-01-01T00:00:01Z', { slug: 'some-other-app' })], []);
  assert.equal(r.passed, false);
});

test('a newer failing status or other-app run with the same name fails the check', async () => {
  const ok = run(1, 'ci', 'success', '2026-01-01T00:00:01Z');
  assert.equal((await verdict([ok], [{ context: 'ci', state: 'failure', created_at: '2026-01-01T00:00:09Z' }])).passed, false);
  assert.equal((await verdict([ok], [{ context: 'ci', state: 'error', created_at: '2026-01-01T00:00:09Z' }])).passed, false);
  assert.equal((await verdict([ok, run(2, 'ci', 'failure', '2026-01-01T00:00:09Z', { slug: 'x' })], [])).passed, false);
  // an OLDER failing status does not matter
  assert.equal((await verdict([ok], [{ context: 'ci', state: 'failure', created_at: '2025-12-31T00:00:00Z' }])).passed, true);
});

test('ties and unknown times fail closed', async () => {
  const at = '2026-01-01T00:00:05Z';
  const ok = run(2, 'ci', 'success', at);
  assert.equal((await verdict([ok], [{ context: 'ci', state: 'failure', created_at: at }])).passed, false, 'status in the same second');
  assert.equal((await verdict([ok, run(1, 'ci', 'failure', at, { slug: 'x' })], [])).passed, false, 'other-app run in the same second');
  assert.equal((await verdict([ok, run(1, 'ci', 'failure', at)], [])).passed, false, 'older-id actions failure in the same second');
  assert.equal((await verdict([ok], [{ context: 'ci', state: 'failure' }])).passed, false, 'failing status with no timestamp');
  assert.equal((await verdict([ok, { id: 9, name: 'ci', conclusion: 'failure', app: { slug: 'x' } }], [])).passed, false, 'failing run with no timestamp');
  assert.equal((await verdict([ok], [{ context: 'ci', state: 'success', created_at: at }])).passed, true, 'a passing status is harmless');
});

test('an actions failure followed by an actions success re-run passes', async () => {
  const r = await verdict([run(1, 'ci', 'failure', '2026-01-01T00:00:01Z'), run(2, 'ci', 'success', '2026-01-01T00:00:09Z')], []);
  assert.equal(r.passed, true);
  const back = await verdict([run(1, 'ci', 'success', '2026-01-01T00:00:01Z'), run(2, 'ci', 'failure', '2026-01-01T00:00:09Z')], []);
  assert.equal(back.passed, false);
});

test('an unknown check name is missing', async () => {
  assert.equal((await verdict([], [], 'other')).state, 'missing');
});

test('client signoff uses the latest labeled event and returns the actor', async () => {
  const ev = (event, at, who, label = 'staging-verified') => ({ event, created_at: at, actor: { login: who }, label: { name: label } });
  const gh = (events) => client({ [`${P}/issues/7/events?per_page=100`]: { body: events } });
  assert.deepEqual(await gh([ev('labeled', 'T1', 'a'), ev('unlabeled', 'T2', 'b'), ev('labeled', 'T3', 'carol')]).signoff(7), { at: 'T3', actor: 'carol' });
  assert.equal(await gh([ev('labeled', 'T1', 'a'), ev('unlabeled', 'T2', 'b')]).signoff(7), null);
  assert.equal(await gh([ev('labeled', 'T1', 'a', 'bug')]).signoff(7), null);
});

test('client reads a file at a ref (base64), null on 404, resolves shas', async () => {
  const gh = client({
    [`${P}/contents/ship-safely.json?ref=refs%2Ftags%2Fv1.0.0`]: { body: { content: Buffer.from('{"a":1}').toString('base64') + '\n' } },
    [`${P}/contents/.github/workflows/deploy-staging.yml?ref=${SHA}`]: { body: { content: Buffer.from('on: push').toString('base64') } },
    [`${P}/commits/${SHA}`]: { body: { sha: SHA } },
  });
  assert.equal(await gh.fileAt('refs/tags/v1.0.0', 'ship-safely.json'), '{"a":1}');
  assert.equal(await gh.fileAt('refs/tags/v0.0.1', 'ship-safely.json'), null);
  assert.equal(await gh.fileAt(SHA, STAGING_WF), 'on: push');
  assert.equal(await gh.fullSha(SHA), SHA);
});

test('client only accepts deploy-staging runs of the right file and trigger', async () => {
  const mk = (id, over) => ({ id, head_sha: SHA, path: '.github/workflows/deploy-staging.yml', event: 'push', head_branch: 'main', conclusion: 'success', created_at: `2026-01-0${id}T00:00:00Z`, updated_at: `2026-01-0${id}T00:05:00Z`, ...over });
  const withRuns = (runs) => client({ [`${P}/actions/workflows/deploy-staging.yml/runs?head_sha=${SHA}&per_page=100`]: { body: { workflow_runs: runs } } });
  const push = { event: 'push', branch: 'main' };
  const hot = { event: 'workflow_dispatch', branchPrefix: 'hotfix/' };
  // newest qualifying run wins
  assert.deepEqual(await withRuns([mk(1), mk(2, { conclusion: 'failure' })]).stagingRun(SHA, push), { conclusion: 'failure', status: 'completed', updatedAt: '2026-01-02T00:05:00Z' });
  assert.equal(await withRuns([]).stagingRun(SHA, push), null);
  // a suffix on the path is fine; another file is not
  assert.ok(await withRuns([mk(1, { path: '.github/workflows/deploy-staging.yml@refs/heads/main' })]).stagingRun(SHA, push));
  assert.equal(await withRuns([mk(1, { path: '.github/workflows/evil.yml' })]).stagingRun(SHA, push), null, 'wrong path');
  // single/batch: only a push to the default branch
  assert.equal(await withRuns([mk(1, { head_branch: 'feature/x' })]).stagingRun(SHA, push), null, 'push on another branch');
  assert.equal(await withRuns([mk(1, { event: 'workflow_dispatch', head_branch: 'main' })]).stagingRun(SHA, push), null, 'dispatch is not a merge');
  assert.equal(await withRuns([mk(1, { event: 'workflow_dispatch', head_branch: 'hotfix/a' })]).stagingRun(SHA, push), null, 'hotfix dispatch does not stage main');
  // hotfix: only a dispatch on hotfix/*
  assert.ok(await withRuns([mk(1, { event: 'workflow_dispatch', head_branch: 'hotfix/a' })]).stagingRun(SHA, hot));
  assert.equal(await withRuns([mk(1)]).stagingRun(SHA, hot), null, 'push on main does not stage a hotfix');
  assert.equal(await withRuns([mk(1, { event: 'workflow_dispatch', head_branch: 'main' })]).stagingRun(SHA, hot), null, 'dispatch on main');
  assert.equal(await withRuns([mk(1, { event: 'push', head_branch: 'hotfix/a' })]).stagingRun(SHA, hot), null, 'push is not a hand run');
  assert.equal(await withRuns([mk(1, { head_sha: 'c'.repeat(40) })]).stagingRun(SHA, push), null, 'other commit');
});

test('the newest staging attempt counts: a re-run of an older run that started later wins', async () => {
  // Two push runs of deploy-staging.yml for the same commit (a re-push of the commit). Run 1 was
  // created first, then re-run after run 2: its latest attempt started (run_started_at) last.
  const run = (id, over) => ({ id, head_sha: SHA, path: '.github/workflows/deploy-staging.yml', event: 'push', head_branch: 'main', status: 'completed', ...over });
  const withRuns = (runs) => client({ [`${P}/actions/workflows/deploy-staging.yml/runs?head_sha=${SHA}&per_page=100`]: { body: { workflow_runs: runs } } });
  const push = { event: 'push', branch: 'main' };
  const older = (over) => run(1, { created_at: '2026-01-01T00:00:00Z', run_attempt: 2, run_started_at: '2026-01-03T00:00:00Z', updated_at: '2026-01-03T00:05:00Z', ...over });
  const newer = run(2, { created_at: '2026-01-02T00:00:00Z', run_attempt: 1, run_started_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:05:00Z', conclusion: 'success' });
  // The re-run failed after run 2 passed: what staging runs now is the failed attempt.
  assert.deepEqual(await withRuns([older({ conclusion: 'failure' }), newer]).stagingRun(SHA, push), { conclusion: 'failure', status: 'completed', updatedAt: '2026-01-03T00:05:00Z' });
  assert.deepEqual(await withRuns([newer, older({ conclusion: 'failure' })]).stagingRun(SHA, push), { conclusion: 'failure', status: 'completed', updatedAt: '2026-01-03T00:05:00Z' }, 'order of the list does not matter');
  // The re-run is still going: in progress, no conclusion yet.
  assert.deepEqual(await withRuns([older({ status: 'in_progress', conclusion: null }), newer]).stagingRun(SHA, push), { conclusion: null, status: 'in_progress', updatedAt: '2026-01-03T00:05:00Z' });
  // The re-run passed later: its finish time is the one the sign-off must follow.
  assert.deepEqual(await withRuns([older({ conclusion: 'success' }), newer]).stagingRun(SHA, push), { conclusion: 'success', status: 'completed', updatedAt: '2026-01-03T00:05:00Z' });
  // No run_started_at (an older API answer): created_at decides, as before.
  const noStart = (id, day, conclusion) => run(id, { created_at: `2026-01-0${day}T00:00:00Z`, updated_at: `2026-01-0${day}T00:05:00Z`, conclusion });
  assert.equal((await withRuns([noStart(1, 1, 'failure'), noStart(2, 2, 'success')]).stagingRun(SHA, push)).conclusion, 'success');
  // And through the gate: a sign-off given before the re-run finished does not count.
  const gate = await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ methods: {
    stagingRun: withRuns([older({ conclusion: 'success' }), newer]).stagingRun,
    signoff: async () => ({ at: '2026-01-02T12:00:00Z', actor: 'dev' }),
  } }), config: WEB });
  assert.match(gate.reasons.join('\n'), /added before the latest staging deploy/);
});

test('the gate asks for the push form in single/batch and the hotfix form in hotfix', async () => {
  const seen = [];
  const methods = { stagingRun: async (s, form) => { seen.push(form); return { conclusion: 'success', updatedAt: '2026-01-01T12:00:00Z' }; } };
  await checkRelease({ sha: SHA, mode: 'single', gh: fakeGh({ methods }), config: WEB });
  await checkRelease({ sha: SHA, mode: 'hotfix', lastTag: 'v1.0.0', gh: fakeGh({ prs: { [SHA]: [hotfixPr()] }, checks: { [SHA]: { ci: 'success', security: 'success' } }, methods }), config: WEB });
  assert.deepEqual(seen, [{ event: 'push', branch: 'main' }, { event: 'workflow_dispatch', branchPrefix: 'hotfix/' }]);
});

// ---- hotfix: .github/ must be unchanged since the last release (root tree compare) ----

const hotChecks = { [SHA]: { ci: 'success', security: 'success' } };
/** A hotfix release where rootTree answers `atTag` for the last tag's commit and `atSha` for the released commit. */
function hotfixWithTrees(atTag, atSha, extra = {}) {
  const asked = [];
  const rootTree = async (c) => {
    asked.push(c);
    if (c === TAG_SHA) return atTag;
    if (c === SHA) return atSha;
    throw new Error(`unexpected tree ${c}`);
  };
  const gh = fakeGh({ prs: { [SHA]: [hotfixPr()] }, checks: hotChecks, methods: { rootTree, ...extra } });
  return { asked, result: checkRelease({ sha: SHA, mode: 'hotfix', lastTag: 'v1.0.0', gh, config: WEB }) };
}
const changesGithub = /This hotfix changes \.github\/.*ship that as a normal change/;

test('hotfix .github/ check: an identical .github tree passes', async () => {
  const { asked, result } = hotfixWithTrees(tree(GITHUB_DIR), tree(GITHUB_DIR, { path: 'README.md', type: 'blob', sha: '7'.repeat(40) }));
  const r = await result;
  assert.equal(r.ok, true, r.reasons.join('\n'));
  assert.deepEqual(asked.sort(), [SHA, TAG_SHA].sort(), 'compares the last tag commit with the released commit');
});

test('hotfix .github/ check: a different .github tree sha refuses', async () => {
  const r = await hotfixWithTrees(tree(GITHUB_DIR), tree({ ...GITHUB_DIR, sha: '8'.repeat(40) })).result;
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), changesGithub);
});

test('hotfix .github/ check: .github present on only one side refuses', async () => {
  for (const [atTag, atSha, label] of [
    [tree(), tree(GITHUB_DIR), 'added by the hotfix'],
    [tree(GITHUB_DIR), tree(), 'removed by the hotfix'],
    [tree(GITHUB_DIR), tree({ ...GITHUB_DIR, type: 'blob' }), 'replaced by a file of the same sha (only a tree counts)'],
  ]) {
    const r = await hotfixWithTrees(atTag, atSha).result;
    assert.equal(r.ok, false, label);
    assert.match(r.reasons.join('\n'), changesGithub, label);
  }
});

test('hotfix .github/ check: a truncated root tree refuses (fail closed)', async () => {
  for (const [atTag, atSha, label] of [
    [{ ...tree(GITHUB_DIR), truncated: true }, tree(GITHUB_DIR), 'truncated at the tag'],
    [tree(GITHUB_DIR), { ...tree(GITHUB_DIR), truncated: true }, 'truncated at the released commit'],
  ]) {
    const r = await hotfixWithTrees(atTag, atSha).result;
    assert.equal(r.ok, false, label);
    assert.match(r.reasons.join('\n'), /only part of the top-level file list.*cannot tell whether this hotfix changes \.github\//, label);
  }
});

test('hotfix .github/ check: .github absent on both sides passes', async () => {
  const r = await hotfixWithTrees(tree(), tree()).result;
  assert.equal(r.ok, true, r.reasons.join('\n'));
});

test('hotfix .github/ check uses the full sha of an abbreviated release', async () => {
  const asked = [];
  const gh = fakeGh({ prs: { [SHA.slice(0, 7)]: [hotfixPr()] }, checks: hotChecks, methods: {
    fullSha: async () => SHA,
    rootTree: async (c) => { asked.push(c); return tree(GITHUB_DIR); },
  } });
  const r = await checkRelease({ sha: SHA.slice(0, 7), mode: 'hotfix', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, true, r.reasons.join('\n'));
  assert.deepEqual(asked.sort(), [SHA, TAG_SHA].sort());
});

test('client reads the non-recursive root tree of a commit; changedFiles is gone', async () => {
  const log = [];
  const gh = client({
    [`${P}/git/trees/${SHA}`]: { body: { sha: 'r'.repeat(40), truncated: false, tree: [
      { path: '.github', mode: '040000', type: 'tree', sha: '9'.repeat(40), url: 'x' },
      { path: 'a.js', mode: '100644', type: 'blob', sha: '1'.repeat(40), size: 3, url: 'y' },
    ] } },
    [`${P}/git/trees/${TAG_SHA}`]: { body: { sha: 'q'.repeat(40), truncated: true, tree: [] } },
  }, log);
  assert.deepEqual(await gh.rootTree(SHA), { truncated: false, tree: [
    { path: '.github', type: 'tree', sha: '9'.repeat(40) },
    { path: 'a.js', type: 'blob', sha: '1'.repeat(40) },
  ] });
  assert.equal((await gh.rootTree(TAG_SHA)).truncated, true);
  assert.deepEqual(log.map((x) => new URL(x.url).search), ['', ''], 'never recursive');
  assert.equal(gh.changedFiles, undefined);
});

// ---- hotfix: deploy-staging.yml must not let a hand run pick what to deploy ----

test('the deploy-staging.yml template passes the hand-run check', () => {
  assert.notEqual(STAGING_TEXT, STAGING_TEMPLATE, 'the render lines were removed');
  assert.match(STAGING_TEXT, /^on:\n {2}push:\n/m, 'the trigger list is still there');
  assert.equal(stagingWorkflowProblem(STAGING_TEXT), null);
  assert.equal(stagingWorkflowProblem('\uFEFF' + STAGING_TEXT.replace(/\n/g, '\r\n')), null, 'BOM and CRLF');
});

/** The template with `inputs` added under its workflow_dispatch trigger. */
function withDispatchInputs(text = STAGING_TEXT) {
  const out = text.replace(/^ {2}workflow_dispatch:[ \t]*$/m, '  workflow_dispatch:\n    inputs:\n      ref:\n        description: commit to deploy\n        required: false');
  assert.notEqual(out, text, 'the template still has a bare workflow_dispatch: line to extend');
  return out;
}

test('hotfix refuses a deploy-staging.yml whose workflow_dispatch declares inputs', async () => {
  const asked = [];
  const variant = withDispatchInputs();
  const gh = fakeGh({ prs: { [SHA.slice(0, 7)]: [hotfixPr()] }, checks: hotChecks, methods: {
    fullSha: async () => SHA,
    fileAt: async (ref, p) => { asked.push([ref, p]); return variant; },
  } });
  const r = await checkRelease({ sha: SHA.slice(0, 7), mode: 'hotfix', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, false);
  const text = r.reasons.join('\n');
  assert.match(text, /deploy-staging\.yml.*workflow_dispatch.*inputs/);
  assert.match(text, /commit other than the one it ran on/, 'explains why');
  assert.deepEqual(asked, [[SHA, STAGING_WF]], 'reads the workflow at the full released sha');
});

test('hotfix refuses when deploy-staging.yml is absent at the released sha', async () => {
  const gh = fakeGh({ prs: { [SHA]: [hotfixPr()] }, checks: hotChecks, methods: { fileAt: async () => null } });
  const r = await checkRelease({ sha: SHA, mode: 'hotfix', lastTag: 'v1.0.0', gh, config: WEB });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join('\n'), /deploy-staging\.yml is missing at aaaaaaa/);
});

test('single and batch do not read deploy-staging.yml (their staging run is a push, which takes no inputs)', async () => {
  const methods = { fileAt: async (ref, p) => (p === STAGING_WF ? withDispatchInputs() : JSON.stringify(WEB)) };
  for (const mode of ['single', 'batch']) {
    const r = await checkRelease({ sha: SHA, mode, lastTag: 'v1.0.0', gh: fakeGh({ methods }), config: WEB });
    assert.equal(r.ok, true, mode + ': ' + r.reasons.join('\n'));
  }
});

const BASE = 'name: deploy-staging\n';
const JOBS = '\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo "inputs: none here; workflow_dispatch ok"\n';
// A variant may start with a document marker, which goes before the name line.
// Jobs that never mention inputs: for variants whose refusal must come from the on: section alone
// (otherwise a reader that ran on past the section would refuse for the wrong reason).
const PLAIN_JOBS = '\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploy\n';
const workflowWith = (on, jobs = JOBS) => (on.startsWith('---\n') ? '---\n' + BASE + on.slice(4) : BASE + on) + jobs;
const variants = {
  // [on-section text, expected: true = refused]
  'block inputs': ['on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n    inputs:\n      ref:\n        type: string\n', true],
  'flow inputs': ['on:\n  push:\n  workflow_dispatch: {inputs: {ref: {type: string}}}\n', true],
  'flow on': ['on: {push: {branches: [main]}, workflow_dispatch: {inputs: {ref: {}}}}\n', true],
  'flow on over lines': ['on: {push: {branches: [main]},\n  workflow_dispatch: {inputs: {ref: {}}}}\n', true],
  'quoted keys': ['"on":\n  "workflow_dispatch":\n    "inputs":\n      ref: {}\n', true],
  'single-quoted keys': ["'on':\n  'workflow_dispatch':\n    'inputs':\n      ref: {}\n", true],
  'complex key': ['on:\n  workflow_dispatch:\n    ? inputs\n    : ref: {}\n', true],
  'hash inside quotes is not a comment': ["on:\n  workflow_dispatch: {x: ' #', inputs: {ref: {}}}\n", true, PLAIN_JOBS],
  'escaped key': ['on:\n  workflow_dispatch:\n    "\\x69nputs":\n      ref: {}\n', true],
  'alias': ['x: &wd\n  inputs:\n    ref: {}\non:\n  workflow_dispatch: *wd\n', true],
  'no on key': ['true:\n  workflow_dispatch:\n', true],
  'two on keys': ['on:\n  push:\non:\n  workflow_dispatch:\n', true],
  'second document': ['on:\n  push:\n---\non:\n  workflow_dispatch:\n    inputs:\n      ref: {}\n', true],
  'second document without on': ['on:\n  workflow_dispatch:\n---\nname: other\n', true],
  'flow on with an unindented line': ['on: {push: {branches: [main]},\nworkflow_dispatch: {inputs: {ref: {}}}}\n', true],
  "doubled single quote": ["on:\n  workflow_dispatch: {x: 'it''s #', inputs: {ref: {}}}\n", true, PLAIN_JOBS],
  'apostrophe in a plain scalar': ["on:\n  push:\n    branches:\n      - it's-main\n  workflow_dispatch:\n", true],
  'tag on a branch name': ['on:\n  push:\n    branches:\n      - !!str main\n  workflow_dispatch:\n', true],
  'block scalar in the trigger list': ['on:\n  push:\n    branches: |\n      main\n  workflow_dispatch:\n', true],
  'anchor in the trigger list': ['on:\n  push: &p\n    branches: [main]\n  workflow_dispatch:\n', true],
  'merge key in the trigger list': ['on:\n  push:\n    <<: {branches: [main]}\n  workflow_dispatch:\n', true],
  'NEL line break in a run script': ['on:\n  workflow_dispatch:\n', true, '\njobs:\n  deploy:\n    steps:\n      - run: echo a\u0085b\n'],
  'escaped on key next to a plain one': ['on:\n  push:\n"o\\x6en":\n  workflow_dispatch:\n    inputs:\n      ref: {}\n', true],
  'complex on key next to a plain one': ['on:\n  push:\n? on\n: workflow_dispatch:\n    inputs:\n      ref: {}\n', true],
  'column-0 comment inside the trigger list': ['on:\n  push:\n# a note\n  workflow_dispatch:\n    inputs:\n      ref: {}\n', true, PLAIN_JOBS],
  'second document after the jobs': ['on:\n  workflow_dispatch:\n', true, PLAIN_JOBS + '---\nname: other\n'],
  'tag alone on a branch name': ['on:\n  push:\n    branches:\n      - !local\n  workflow_dispatch:\n', true],
  'comment with quote characters': ["on:\n  push: # it's \"fine\"\n    branches:\n      - main # see 'x'\n  workflow_dispatch:\n", false],
  'quoted branch patterns': ["on:\n  push:\n    branches: [main, 'release/*', \"hotfix/**\"]\n    paths-ignore:\n      - 'docs/**'\n  workflow_dispatch:\n", false],
  'bare dispatch': ['on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n', false],
  'null dispatch': ['on:\n  push:\n  workflow_dispatch: ~\n', false],
  'empty flow dispatch': ['on:\n  workflow_dispatch: {}\n', false],
  'list form': ['on: [push, workflow_dispatch]\n', false],
  'scalar form': ['on: workflow_dispatch\n', false],
  'quoted on': ['"on":\n  workflow_dispatch:\n', false],
  'comments mentioning inputs': ['on: # inputs: never\n  push:\n  # inputs:\n  workflow_dispatch: # inputs here would let a run pick a ref\n', true],
  'a comment before on: may mention inputs': ['# no inputs: it deploys github.sha\non:\n  push:\n  workflow_dispatch:\n', false],
  'leading document marker': ['---\non:\n  workflow_dispatch:\n', false],
};

test('the hand-run check reads the trigger list, not the jobs, and fails closed', () => {
  for (const [label, [on, refused, jobs]] of Object.entries(variants)) {
    const text = workflowWith(on, jobs);
    assert.equal(stagingWorkflowProblem(text) !== null, refused, `${label}: ${stagingWorkflowProblem(text)}`);
  }
  // a jobs section that mentions inputs and workflow_dispatch (run script) is fine
  assert.equal(stagingWorkflowProblem(BASE + 'on:\n  workflow_dispatch:\n' + JOBS), null);
});

test('the hand-run check never passes a file the yaml package reads as having dispatch inputs', () => {
  let compared = 0;
  for (const [label, [on, , jobs]] of Object.entries(variants)) {
    const text = workflowWith(on, jobs);
    let data;
    try { data = parseYaml(text); } catch { continue; } // yaml rejects it; GitHub would too
    const trig = data?.on;
    const hasInputs = Boolean(trig && typeof trig === 'object' && !Array.isArray(trig) && trig.workflow_dispatch && typeof trig.workflow_dispatch === 'object' && 'inputs' in trig.workflow_dispatch);
    compared++;
    if (hasInputs) assert.notEqual(stagingWorkflowProblem(text), null, `${label}: yaml sees inputs but the gate passed it`);
  }
  assert.ok(compared >= 12, `compared ${compared} variants`);
});

test('inputs inside a comment in the on: section refuses', () => {
  for (const on of [
    'on:\n  workflow_dispatch: # inputs\n',
    'on:\n  push:\n  # INPUTS: ref\n  workflow_dispatch:\n',
    'on: # Inputs\n  workflow_dispatch:\n',
  ]) {
    assert.match(String(stagingWorkflowProblem(workflowWith(on, PLAIN_JOBS))), /inputs/, on);
  }
});

// Shapes where a reader with its own quote and comment rules disagrees with YAML.
// Each is checked against the yaml package first, so the test proves YAML really sees dispatch inputs.
const DIFFERENTIAL = {
  'quote after a mid-token colon, then a hash in a real quote (flow)': "on:\n  push:\n    branches: [x:'a]\n  workflow_dispatch: {y: ' #', inputs: {ref: {}}}\n",
  'quote after a mid-token colon, then a hash in a real quote (block)': "on:\n  push:\n    branches:\n      - x:'a\n  workflow_dispatch: {y: ' #', inputs: {ref: {}}}\n",
  'double quote after a mid-token colon': 'on:\n  push:\n    branches:\n      - x:"a\n  workflow_dispatch: {y: " #", inputs: {ref: {}}}\n',
  'quote character mid-token': "on:\n  workflow_dispatch: {x: a'b, inputs: {ref: {}}}\n",
  'quote right after a hash': "on:\n  push:\n    branches:\n      - a #'\n  workflow_dispatch:\n    inputs: {ref: {}}\n",
  'tab before a hash': "on:\n  push:\n    branches:\n      - a\t#'\n  workflow_dispatch: {y: 'b #', inputs: {ref: {}}}\n",
};

test('quote and comment shapes that YAML reads as dispatch inputs are refused', () => {
  for (const [label, on] of Object.entries(DIFFERENTIAL)) {
    const text = workflowWith(on, PLAIN_JOBS);
    const wd = parseYaml(text)?.on?.workflow_dispatch;
    assert.ok(wd && typeof wd === 'object' && 'inputs' in wd, `${label}: yaml must see dispatch inputs for this case to mean anything`);
    assert.notEqual(stagingWorkflowProblem(text), null, `${label}: passed`);
  }
});

test('client ancestry, head, merge base, tag and default branch calls', async () => {
  const log = [];
  const gh = client({
    [`${P}`]: { body: { default_branch: 'trunk' } },
    [`${P}/git/ref/heads/trunk`]: { body: { object: { type: 'commit', sha: 'c'.repeat(40) } } },
    [`${P}/git/ref/tags/v1.0.0`]: { body: { object: { type: 'commit', sha: 't'.repeat(40) } } },
    [`${P}/git/ref/tags/v2.0.0`]: { body: { object: { type: 'tag', sha: 'g'.repeat(40) } } },
    [`${P}/git/tags/${'g'.repeat(40)}`]: { body: { object: { type: 'commit', sha: 'u'.repeat(40) } } },
    [`${P}/compare/${SHA}...${'c'.repeat(40)}?per_page=1`]: { body: { status: 'ahead' } },
    [`${P}/compare/${'9'.repeat(40)}...${'c'.repeat(40)}?per_page=1`]: { body: { status: 'diverged' } },
    [`${P}/compare/${'9'.repeat(40)}...${'d'.repeat(40)}?per_page=1`]: { body: { status: 'identical' } },
    [`${P}/compare/${'t'.repeat(40)}...${SHA}?per_page=1`]: { body: { merge_base_commit: { sha: 'm'.repeat(40) } } },
    [`${P}/compare/${'t'.repeat(40)}...${SHA}?per_page=100`]: { body: { commits: [{ sha: '1' }, { sha: '2' }] } },
  }, log);
  assert.equal(await gh.defaultBranch(), 'trunk');
  assert.equal(await gh.headOf('trunk'), 'c'.repeat(40));
  assert.equal(await gh.tagCommit('v1.0.0'), 't'.repeat(40), 'lightweight tag');
  assert.equal(await gh.tagCommit('v2.0.0'), 'u'.repeat(40), 'annotated tag is dereferenced');
  assert.equal(await gh.isAncestor(SHA, 'trunk'), true);
  assert.equal(await gh.isAncestor('9'.repeat(40), 'trunk'), false, 'a branch name is compared through the branch head, never as a ref a tag could shadow');
  assert.equal(await gh.isAncestor('9'.repeat(40), 'd'.repeat(40)), true, 'a full sha is compared as it is');
  assert.equal(await gh.mergeBase('t'.repeat(40), SHA), 'm'.repeat(40));
  assert.deepEqual(await gh.commitsBetween('v1.0.0', SHA), ['1', '2']);
});

test('commitsBetween with no tag stops after enough pages to know there are over 100', async () => {
  const log = [];
  const page = (n) => Array.from({ length: 100 }, (_, i) => ({ sha: `${n}-${i}` }));
  const next = (n) => `<https://api.example.test${P}/commits?sha=${SHA}&per_page=100&page=${n}>; rel="next"`;
  const gh = client({
    [`${P}/commits?sha=${SHA}&per_page=100`]: { body: page(1), link: next(2) },
    [`${P}/commits?sha=${SHA}&per_page=100&page=2`]: { body: page(2), link: next(3) },
  }, log);
  const r = await gh.commitsBetween(null, SHA);
  assert.equal(r.length, 200);
  assert.equal(log.length, 2);
});

// ---- the command line ----

function envFor(extra = {}) {
  return { GITHUB_TOKEN: 'tok', GITHUB_REPOSITORY: 'example-org/example-app', ...extra };
}
function capture() {
  const out = [];
  return { out, log: (m) => out.push(String(m)), err: (m) => out.push(String(m)) };
}

test('CLI rejects bad arguments with exit 2', async () => {
  const bad = [
    [],
    ['--sha', 'zzz', '--mode', 'single'],
    ['--sha', SHA, '--mode', 'weird'],
    ['--sha', SHA],
    ['--sha', SHA, '--mode', 'batch', '--last-tag', 'release-1'],
    ['--sha', SHA, '--mode', 'batch', '--last-tag', 'v1; rm -rf'],
    ['--sha', SHA, '--mode', 'single', '--nope', 'x'],
  ];
  for (const argv of bad) {
    const c = capture();
    assert.equal(await main(argv, { env: envFor(), ...c }), 2, argv.join(' '));
    assert.match(c.out.join('\n'), /usage/i);
  }
});

test('CLI exits 2 without GITHUB_TOKEN or GITHUB_REPOSITORY', async () => {
  for (const env of [{ GITHUB_REPOSITORY: 'a/b' }, { GITHUB_TOKEN: 't' }, { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'not a repo' }]) {
    const c = capture();
    assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env, ...c }), 2);
  }
});

test('CLI prints the pass line, and exit 1 with reasons on refusal or API failure', async () => {
  let c = capture();
  assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env: envFor(), gh: fakeGh(), ...c }), 0);
  assert.match(c.out.join('\n'), new RegExp(`Release gate passed for ${SHA}`));
  assert.match(c.out.join('\n'), /PR #7 signed off by @dev/);

  c = capture();
  assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env: envFor(), gh: fakeGh({ prs: {} }), ...c }), 1);
  assert.match(c.out.join('\n'), /no merged pull request/);

  c = capture();
  // The real client against a fetch that always answers 500: fail closed.
  const failing = async () => new Response('{"message":"Server Error"}', { status: 500 });
  assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env: envFor(), fetchImpl: failing, ...c }), 1);
  assert.match(c.out.join('\n'), /500/);
});

test('CLI reads ship-safely.json at the released commit through the API, never from the working directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  // A lax config in the folder the gate runs from must not matter.
  fs.writeFileSync(path.join(dir, 'ship-safely.json'), JSON.stringify({ app: { kind: 'mobile-ota' } }));
  const asked = [];
  const ghWith = (text) => fakeGh({
    checks: { ['b'.repeat(40)]: { ci: 'success', security: 'success', qa: 'success' } },
    methods: { fileAt: async (ref, p) => { asked.push([ref, p]); return p === 'ship-safely.json' ? text : null; } },
  });
  let c = capture();
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env: envFor(), gh: ghWith('{ not json'), ...c }), 1);
  } finally { process.chdir(cwd); }
  assert.match(c.out.join('\n'), /stress/, 'a broken config at the sha requires all four checks');
  assert.deepEqual(asked, [[SHA, 'ship-safely.json']]);
  c = capture();
  assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env: envFor(), gh: ghWith(JSON.stringify(WEB)), ...c }), 0);
  c = capture();
  assert.equal(await main(['--sha', SHA, '--mode', 'single'], { env: envFor(), gh: ghWith(null), ...c }), 1, 'no config at the sha requires all four');
});

test('CLI prints warnings as workflow warnings and still passes', async () => {
  const c = capture();
  const gh = fakeGh({ methods: { filesChanged: async () => ({ files: ['.github/workflows/ci.yml'], complete: true }) } });
  assert.equal(await main(['--sha', SHA, '--mode', 'single', '--last-tag', 'v1.0.0'], { env: envFor(), gh, ...c }), 0);
  assert.ok(c.out.some((l) => /^::warning::This release changes workflow files since v1\.0\.0: \.github\/workflows\/ci\.yml/.test(l)), c.out.join('\n'));
});

test('running the file directly exits 2 on bad arguments (entry guard works)', async () => {
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, '--sha', 'nope']);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
  assert.equal(r.status, 2);
  assert.match(r.out, /usage/i);
});

// ---- which tags count as releases ----

const C = (n) => String(n).repeat(40);
const RUN_OK = (tag, sha, over = {}) => ({
  path: '.github/workflows/deploy-production.yml', head_branch: 'main', head_sha: sha, event: 'workflow_dispatch',
  conclusion: 'success', display_title: `deploy-production auto ${sha}`, ...over,
});
/**
 * A repository's tags, Releases and deploy-production runs. `rel` maps a tag to its Release:
 * { run: id } (the line the workflow writes) or { body }. `offMain` lists commits that are not in
 * the default branch's history; every other commit is.
 */
function releaseSrc({ tags, rel = {}, runs = {}, jobs = {}, offMain = [] }) {
  const calls = { run: [], onDefaultBranch: [] };
  const releases = Object.entries(rel).map(([tag, r]) => ({
    tag, draft: r.draft === true,
    body: r.body ?? (r.run ? `Released with ship-safely.\n\nship-safely-run: ${r.run}\n\n## What's changed` : 'Notes.'),
  }));
  return {
    calls,
    tags: Object.entries(tags).map(([name, d]) => ({ name, sha: C(d) })),
    releases,
    run: async (id) => { calls.run.push(id); return runs[id] ?? null; },
    jobs: async (id) => jobs[id] ?? [],
    onDefaultBranch: async (sha) => { calls.onDefaultBranch.push(sha); return !offMain.map(C).includes(sha); },
  };
}
/** A tag released by deploy-production run `id`, with everything that run leaves behind. */
function released(id, tag, d, over = {}) {
  return { runs: { [id]: RUN_OK(tag, C(d), over) }, jobs: { [id]: [{ name: 'gate', conclusion: 'success' }, { name: `release ${tag} ${C(d)}`, conclusion: 'success' }] } };
}
const merge = (...xs) => ({ runs: Object.assign({}, ...xs.map((x) => x.runs)), jobs: Object.assign({}, ...xs.map((x) => x.jobs)) });
const names = (r) => r.releases.map((x) => x.tag);
const why = (r, tag) => r.skipped.find((s) => s.tag === tag)?.why ?? '';
const select = (src) => selectReleases(src, { defaultBranch: 'main' });

test('releases: a Release from a successful deploy-production run of this tag and commit is trusted', async () => {
  const r = await select(releaseSrc({
    tags: { 'v1.10.0': 3, 'v1.9.0': 2 },
    rel: { 'v1.9.0': { run: '101' }, 'v1.10.0': { run: '102' } },
    ...merge(released('101', 'v1.9.0', 2), released('102', 'v1.10.0', 3, { display_title: `deploy-production 1.10.0 ${C(3)}`, path: '.github/workflows/deploy-production.yml@refs/heads/main' })),
  }));
  assert.deepEqual(names(r), ['v1.9.0', 'v1.10.0'], 'semantic order; a version typed without v and an @ref in the path are fine');
  assert.equal(r.releases[1].sha, C(3));
  assert.deepEqual(r.skipped, []);
});

test('releases: a Release citing a run that released something else, or a run that is not the real thing, is skipped', async () => {
  const tags = { 'v1.0.0': 2, 'v2.0.0': 4 };
  const real = released('101', 'v1.0.0', 2);
  // A forged v2.0.0 Release that cites the real run of v1.0.0.
  let r = await select(releaseSrc({ tags, rel: { 'v1.0.0': { run: '101' }, 'v2.0.0': { run: '101' } }, ...real }));
  assert.deepEqual(names(r), ['v1.0.0']);
  assert.match(why(r, 'v2.0.0'), /released something else/);
  // The same, but the forged tag sits on the very commit v1.0.0 released: the release job's name binds the tag.
  r = await select(releaseSrc({ tags: { 'v1.0.0': 2, 'v2.0.0': 2 }, rel: { 'v1.0.0': { run: '101' }, 'v2.0.0': { run: '101' } }, ...real }));
  assert.deepEqual(names(r), ['v1.0.0']);
  assert.match(why(r, 'v2.0.0'), /did not publish v2\.0\.0/);
  // A title naming this tag does not help when the run's release job published another one.
  r = await select(releaseSrc({ tags: { 'v2.0.0': 2 }, rel: { 'v2.0.0': { run: '101' } }, ...released('101', 'v1.0.0', 2, { display_title: `deploy-production v2.0.0 ${C(2)}` }) }));
  assert.match(why(r, 'v2.0.0'), /did not publish v2\.0\.0/);
  // A real release whose tag was deleted and made again on another commit: the run released the old one.
  r = await select(releaseSrc({ tags: { 'v1.0.0': 5 }, rel: { 'v1.0.0': { run: '101' } }, ...real }));
  assert.deepEqual(names(r), [], 'a moved tag is not trusted');
  assert.match(why(r, 'v1.0.0'), /released something else \(deploy-production auto 2{40}\)/);
  // Each property of the run, broken on its own.
  for (const [over, pattern] of [
    [{ conclusion: 'failure' }, /did not succeed/],
    [{ conclusion: null }, /did not succeed/],
    [{ path: '.github/workflows/evil.yml' }, /is not a run of \.github\/workflows\/deploy-production\.yml/],
    [{ head_branch: 'feature' }, /did not run on main/],
    [{ event: 'push' }, /was not started by hand/],
    // A run started from a tag named main reports head_branch main, but ran a commit off main.
    [{ head_sha: C(7) }, /ran commit 7{40}, which is not in the history of main/],
    [{ head_sha: undefined }, /ran commit \(unknown\)/],
  ]) {
    r = await select(releaseSrc({ tags: { 'v1.0.0': 2 }, rel: { 'v1.0.0': { run: '101' } }, ...released('101', 'v1.0.0', 2, over), offMain: [7] }));
    assert.deepEqual(names(r), [], JSON.stringify(over));
    assert.match(why(r, 'v1.0.0'), pattern, JSON.stringify(over));
  }
  // A run whose release job failed, and a run that does not exist.
  const failedJob = { runs: real.runs, jobs: { 101: [{ name: `release v1.0.0 ${C(2)}`, conclusion: 'failure' }] } };
  r = await select(releaseSrc({ tags: { 'v1.0.0': 2 }, rel: { 'v1.0.0': { run: '101' } }, ...failedJob }));
  assert.match(why(r, 'v1.0.0'), /did not publish v1\.0\.0/);
  r = await select(releaseSrc({ tags: { 'v1.0.0': 2 }, rel: { 'v1.0.0': { run: '999' } } }));
  assert.match(why(r, 'v1.0.0'), /run 999 its Release names does not exist/);
});

/** An error the way the GitHub client throws it: with the HTTP status, or none for a network failure. */
const apiError = (status) => Object.assign(new Error(status ? `GitHub answered ${status}` : 'could not reach GitHub (ECONNRESET)'), status ? { status } : {});

test('releases: only a lookup that proves the run is gone skips a tag; any other error stops the list', async () => {
  const base = () => releaseSrc({ tags: { 'v1.0.0': 2, 'v1.0.1': 3 }, rel: { 'v1.0.0': { run: '101' }, 'v1.0.1': { run: '102' } }, ...merge(released('101', 'v1.0.0', 2), released('102', 'v1.0.1', 3)) });
  // The newest release's run, jobs or history check fails for a reason that proves nothing.
  for (const [what, status] of [['run', 502], ['run', 403], ['run', undefined], ['jobs', 500], ['jobs', undefined], ['onDefaultBranch', 503], ['onDefaultBranch', undefined]]) {
    const src = base();
    const real = src[what];
    src[what] = async (x) => {
      if (what === 'onDefaultBranch' ? x === C(3) : x === '102') throw apiError(status);
      return real(x);
    };
    await assert.rejects(select(src), (e) => {
      assert.match(e.message, /v1\.0\.1/, `${what} ${status}: names the tag`);
      assert.match(e.message, new RegExp(status ? `GitHub answered ${status}` : 'could not reach GitHub'), `${what} ${status}: keeps the cause`);
      return true;
    }, `${what} ${status ?? 'network'}: never a shorter list`);
  }
  // A run deleted from GitHub (404) or gone (410): verifiably not a release any more.
  for (const status of [404, 410]) {
    const src = base();
    const real = src.run;
    src.run = async (id) => { if (id === '102') throw apiError(status); return real(id); };
    const r = await select(src);
    assert.deepEqual(names(r), ['v1.0.0'], String(status));
    assert.match(why(r, 'v1.0.1'), /run 102 its Release names does not exist/, String(status));
  }
  // The same for its jobs, and for a commit GitHub does not know.
  let src = base();
  src.jobs = async (id) => { if (id === '102') throw apiError(404); return released('101', 'v1.0.0', 2).jobs['101']; };
  let r = await select(src);
  assert.deepEqual(names(r), ['v1.0.0']);
  assert.match(why(r, 'v1.0.1'), /did not publish v1\.0\.1/);
  src = base();
  src.onDefaultBranch = async (sha) => { if (sha === C(3)) throw apiError(404); return true; };
  r = await select(src);
  assert.deepEqual(names(r), ['v1.0.0']);
  assert.match(why(r, 'v1.0.1'), /not in the history of main/);
});

test('releases: a run that released this tag from a commit off the default branch is skipped, whatever its branch says', async () => {
  // The hotfix case: the run starts on main (head_sha is main's head) and releases another commit.
  const hotfix = released('201', 'v1.0.1', 5, { head_sha: C(3), display_title: `deploy-production auto ${C(5)}` });
  let src = releaseSrc({ tags: { 'v1.0.1': 5 }, rel: { 'v1.0.1': { run: '201' } }, ...hotfix, offMain: [5] });
  let r = await select(src);
  assert.deepEqual(names(r), ['v1.0.1'], 'the released commit may be off main; the commit the run ran may not');
  assert.deepEqual(src.calls.onDefaultBranch, [C(3)], 'the commit the run ran is checked, not the released one');
  // The same run, started from a tag named main that points at a commit off main.
  src = releaseSrc({ tags: { 'v1.0.1': 5 }, rel: { 'v1.0.1': { run: '201' } }, ...hotfix, offMain: [3, 5] });
  r = await select(src);
  assert.deepEqual(names(r), []);
  assert.match(why(r, 'v1.0.1'), /not in the history of main/);
  // An error while checking proves nothing: the list fails instead of leaving the release out.
  src = releaseSrc({ tags: { 'v1.0.1': 5 }, rel: { 'v1.0.1': { run: '201' } }, ...hotfix });
  src.onDefaultBranch = async () => { throw new Error('GitHub answered 500'); };
  await assert.rejects(select(src), /could not check whether v1\.0\.1 is a release/);
});

test('releases: a Release with no run line is skipped, whoever published it', async () => {
  const r = await select(releaseSrc({
    tags: { 'v0.1.0': 1, 'v0.2.0': 2 },
    rel: { 'v0.1.0': { body: 'Baseline: published by hand.' }, 'v0.2.0': { body: 'ship-safely-run: 12 and more on the same line' } },
  }));
  assert.deepEqual(names(r), []);
  assert.match(why(r, 'v0.1.0'), /names no ship-safely run/);
  assert.match(why(r, 'v0.2.0'), /names no ship-safely run/, 'the run line stands alone');
});

test('releases: markers and missing Releases still rule a tag out, and each tag stands on its own evidence', async () => {
  const src = releaseSrc({
    tags: { 'v1.2.3': 1, 'v1.9.0': 2, 'v1.10.0': 3, 'rolled-back/v1.10.0': 3, 'v1.11.0': 4, 'v2.0.0-rc': 4, 'v1.11.1': 5, 'v9.0.0': 9 },
    rel: { 'v1.2.3': { run: '101' }, 'v1.9.0': { run: '102' }, 'v1.10.0': { run: '103' }, 'v1.11.1': { run: '201' }, 'v9.0.0': { run: '201' }, 'v1.11.0': { run: '104', draft: true } },
    ...merge(released('101', 'v1.2.3', 1), released('102', 'v1.9.0', 2), released('103', 'v1.10.0', 3), released('104', 'v1.11.0', 4),
      released('201', 'v1.11.1', 5, { head_sha: C(4) })),
    offMain: [5],
  });
  const r = await select(src);
  // v1.11.1 is a hotfix commit (5) that is on no branch here: where it sits plays no part, and the
  // newer forged v9.0.0 does not push it out.
  assert.deepEqual(names(r), ['v1.2.3', 'v1.9.0', 'v1.11.1']);
  assert.match(why(r, 'v1.10.0'), /rolled back/);
  assert.match(why(r, 'v1.11.0'), /no published GitHub Release/, 'a draft is not published');
  assert.match(why(r, 'v9.0.0'), /released something else/);
  assert.equal(r.skipped.length, 3, 'a tag that is not release-shaped is not even considered');
  assert.ok(!src.calls.run.includes(undefined));
  const day = (tag, d, id) => released(id, tag, d);
  const dated = await selectReleases(releaseSrc({
    tags: { 'v2026.01.02': 3, 'v2026.01.01-2': 2, 'v2026.01.01': 1, 'v1.0.0': 4 },
    rel: { 'v2026.01.02': { run: '3' }, 'v2026.01.01-2': { run: '2' }, 'v2026.01.01': { run: '1' }, 'v1.0.0': { run: '4' } },
    ...merge(day('v2026.01.02', 3, '3'), day('v2026.01.01-2', 2, '2'), day('v2026.01.01', 1, '1'), day('v1.0.0', 4, '4')),
  }), { tagStyle: 'date', defaultBranch: 'main' });
  assert.deepEqual(names(dated), ['v2026.01.01', 'v2026.01.01-2', 'v2026.01.02'], 'date tags sort by day, then by -N');
});

test('CLI --list-releases reads the tags with git and the rest through the API', async () => {
  const refs = `v1.0.0 ${C(2)} \nv1.1.0 ${'e'.repeat(40)} ${C(3)}\nrolled-back/v0.9.0 ${C(1)} \nv0.9.0 ${C(1)} \nv1.2.0 ${C(6)} \n`;
  const git = (args) => {
    assert.equal(args[0], 'for-each-ref');
    return refs;
  };
  const all = merge(released('300', 'v1.0.0', 2), released('301', 'v1.1.0', 3), released('302', 'v1.2.0', 6, { head_sha: C(6) }));
  const asked = [];
  const gh = {
    releases: async () => [
      { tag: 'v1.0.0', draft: false, body: 'Baseline.\n\nship-safely-run: 300' },
      { tag: 'v1.1.0', draft: false, body: 'x\nship-safely-run: 301\n' },
      { tag: 'v0.9.0', draft: false, body: '' },
      { tag: 'v1.2.0', draft: false, body: 'ship-safely-run: 302' },
    ],
    run: async (id) => all.runs[id] ?? null,
    runJobs: async (id) => all.jobs[id] ?? [],
    headOf: async (branch) => { asked.push(`head ${branch}`); return C(8); },
    isAncestor: async (sha, ref) => { asked.push(`${sha.slice(0, 1)}..${ref.slice(0, 1)}`); return sha !== C(6); },
  };
  const argv = ['--list-releases', '--tag-style', 'semver', '--default-branch', 'main'];
  let c = capture();
  assert.equal(await main(argv, { git, gh, ...c }), 0, c.out.join('\n'));
  assert.deepEqual(c.out.filter((l) => !l.startsWith('Not counted')), [`v1.0.0 ${C(2)}`, `v1.1.0 ${C(3)}`], 'annotated tags resolve to their commit');
  assert.ok(c.out.includes('Not counted as a release: v0.9.0, because it was rolled back (it has a rolled-back/ marker).'), c.out.join('\n'));
  assert.ok(c.out.some((l) => /^Not counted as a release: v1\.2\.0, because .*not in the history of main\.$/.test(l)), c.out.join('\n'));
  assert.deepEqual(asked, ['head main', '2..8', '3..8', '6..8'], "the branch's head is resolved once, as a branch, and each run's commit is compared with it");
  c = capture();
  assert.equal(await main(['--list-releases', '--tag-style', 'semver'], { git, gh, ...c }), 2);
  assert.match(c.out.join('\n'), /--default-branch/);
  c = capture();
  assert.equal(await main(argv, { git, env: {}, fetchImpl: async () => { throw new Error('no network in this test'); }, ...c }), 2, 'no token: refused');
  assert.match(c.out.join('\n'), /GITHUB_TOKEN and GITHUB_REPOSITORY \(owner\/name\) must be set/, 'refused for the missing token, before any request');
  c = capture();
  assert.equal(await main(argv, { git, gh: { ...gh, releases: async () => { throw new Error('GitHub answered 500'); } }, ...c }), 2, 'an API error is a failure, never an empty list');
  // A failed lookup of one release's run fails the whole list, so the workflows stop.
  c = capture();
  const flaky = { ...gh, run: async (id) => { if (id === '301') throw Object.assign(new Error('GitHub answered 502 for GET /repos/o/r/actions/runs/301'), { status: 502 }); return all.runs[id] ?? null; } };
  assert.equal(await main(argv, { git, gh: flaky, ...c }), 2, c.out.join('\n'));
  assert.ok(!c.out.some((l) => /^v\d/.test(l)), 'prints no list at all');
  assert.match(c.out.join('\n'), /v1\.1\.0.*GitHub answered 502/);
  // The default branch itself cannot be found: not a reason to drop every release.
  c = capture();
  const noBranch = { ...gh, headOf: async () => { throw Object.assign(new Error('GitHub answered 404 for GET /repos/o/r/git/ref/heads/main'), { status: 404 }); } };
  assert.equal(await main(argv, { git, gh: noBranch, ...c }), 2, c.out.join('\n'));
  assert.match(c.out.join('\n'), /could not find the head of main/);
});

test('client: the Release list, a run and its jobs come from the documented endpoints (the run\'s first attempt)', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(new URL(url).pathname + new URL(url).search);
    const p = new URL(url).pathname;
    const body = p.endsWith('/releases') ? [{ tag_name: 'v1.0.0', draft: false, body: 'b', author: { login: 'owner', type: 'User' } }]
      : p.endsWith('/jobs') ? { jobs: [{ name: 'release v1.0.0 x', conclusion: 'success' }] }
        : { path: 'p', head_branch: 'main', head_sha: 'h', event: 'workflow_dispatch', conclusion: 'success', display_title: 't', extra: 1 };
    return { ok: true, status: 200, json: async () => body, headers: { get: () => null } };
  };
  const gh = createGhClient({ token: 't', repo: 'o/r', fetchImpl });
  assert.deepEqual(await gh.releases(), [{ tag: 'v1.0.0', draft: false, body: 'b' }]);
  assert.deepEqual(await gh.run('42'), { path: 'p', head_branch: 'main', head_sha: 'h', event: 'workflow_dispatch', status: undefined, conclusion: 'success', display_title: 't' });
  assert.deepEqual(await gh.runJobs('42'), [{ name: 'release v1.0.0 x', conclusion: 'success' }]);
  // Attempt 1, never the latest: a re-run of a publishing run is refused and fails, and must not
  // turn a release that was published into one that "did not succeed".
  assert.deepEqual(seen, ['/repos/o/r/releases?per_page=100', '/repos/o/r/actions/runs/42/attempts/1', '/repos/o/r/actions/runs/42/attempts/1/jobs?per_page=100']);
});

test('CLI --list-releases: a publishing run re-run later (and refused) still proves its release', async () => {
  const sha = C(2);
  const run = (conclusion) => ({
    path: '.github/workflows/deploy-production.yml', head_branch: 'main', head_sha: sha, event: 'workflow_dispatch',
    conclusion, display_title: `deploy-production v1.0.0 ${sha}`,
  });
  const jobs = (conclusion) => ({ total_count: 2, jobs: [{ name: 'gate', conclusion }, { name: `release v1.0.0 ${sha}`, conclusion }] });
  // The run as it is now: its latest attempt (2, a re-run) failed in its first step.
  const routes = {
    [`${P}/releases?per_page=100`]: { body: [{ tag_name: 'v1.0.0', draft: false, body: 'Released.\n\nship-safely-run: 77\n' }] },
    [`${P}/actions/runs/77`]: { body: run('failure') },
    [`${P}/actions/runs/77/jobs?per_page=100`]: { body: jobs('failure') },
    [`${P}/actions/runs/77/attempts/2`]: { body: run('failure') },
    [`${P}/actions/runs/77/attempts/2/jobs?per_page=100`]: { body: jobs('failure') },
    [`${P}/actions/runs/77/attempts/1`]: { body: run('success') },
    [`${P}/actions/runs/77/attempts/1/jobs?per_page=100`]: { body: jobs('success') },
    [`${P}/git/ref/heads/main`]: { body: { object: { sha: C(8) } } },
    [`${P}/compare/${sha}...${C(8)}?per_page=1`]: { body: { status: 'ahead' } },
  };
  const git = () => `v1.0.0 ${sha} \n`;
  const argv = ['--list-releases', '--tag-style', 'semver', '--default-branch', 'main'];
  let c = capture();
  assert.equal(await main(argv, { git, gh: client(routes), ...c }), 0, c.out.join('\n'));
  assert.deepEqual(c.out, [`v1.0.0 ${sha}`], 'the first attempt published it, so it is still a release');
  // And the other way round: a first attempt that failed is not rescued by anything later.
  const failedFirst = { ...routes,
    [`${P}/actions/runs/77`]: { body: run('success') },
    [`${P}/actions/runs/77/jobs?per_page=100`]: { body: jobs('success') },
    [`${P}/actions/runs/77/attempts/1`]: { body: run('failure') },
    [`${P}/actions/runs/77/attempts/1/jobs?per_page=100`]: { body: jobs('failure') },
  };
  c = capture();
  assert.equal(await main(argv, { git, gh: client(failedFirst), ...c }), 0, c.out.join('\n'));
  assert.deepEqual(c.out, ['Not counted as a release: v1.0.0, because the run 77 its Release names did not succeed.']);
  // The first attempt succeeded but its release job did not publish this tag: not a release.
  const noPublish = { ...routes, [`${P}/actions/runs/77/attempts/1/jobs?per_page=100`]: { body: { jobs: [{ name: 'gate', conclusion: 'success' }, { name: `release v1.0.0 ${sha}`, conclusion: 'skipped' }] } } };
  c = capture();
  assert.equal(await main(argv, { git, gh: client(noPublish), ...c }), 0, c.out.join('\n'));
  assert.match(c.out.join('\n'), /Not counted as a release: v1\.0\.0, because the run 77 its Release names did not publish v1\.0\.0/);
});

// ---- widening a canary ----

/** A deploy-production or rollback run as the workflow-runs list gives it. */
const listedRun = (id, sha, over = {}) => ({
  id: String(id), status: 'completed', conclusion: 'success', run_attempt: 1,
  created_at: `2026-12-07T10:${String(id).padStart(2, '0')}:00Z`, updated_at: `2026-12-07T10:${String(id).padStart(2, '0')}:30Z`,
  display_title: `deploy-production auto ${sha}`, ...over,
});
const widenSrc = ({ production = [], rollbacks = [], attempts = {}, jobs = {} } = {}) => ({
  productionRuns: async () => production,
  rollbackRuns: async () => rollbacks,
  run: async (id) => attempts[id] ?? null,
  // Unless a test says otherwise, a failed run's deploy job was skipped (the gate refused it).
  jobs: async (id) => jobs[id] ?? [{ name: 'gate', conclusion: 'failure' }, { name: 'deploy', conclusion: 'skipped' }],
});

test('canary: a later step may widen only while production still runs the commit the canary started with', async () => {
  const A = C(1);
  const B = C(2);
  // Step 1 of A succeeded, nothing since: widening A is fine.
  assert.equal(await canaryWidenProblem(widenSrc({ production: [listedRun(20, A)] }), { sha: A, currentRunId: '30' }), null);
  // The run doing the widening is never its own evidence, and neither is a run still going.
  // (Both name another commit here, so counting either would refuse.)
  assert.equal(await canaryWidenProblem(widenSrc({ production: [listedRun(30, B), listedRun(25, B, { status: 'in_progress', conclusion: 'success' }), listedRun(20, A)] }), { sha: A, currentRunId: '30' }), null);
  // main moved: this step would release B, but production runs A.
  let why = await canaryWidenProblem(widenSrc({ production: [listedRun(20, A)] }), { sha: B, currentRunId: '30' });
  assert.match(why, new RegExp(`released ${A}, not ${B}`));
  assert.match(why, /default branch moved/);
  // A newer run the gate refused (its deploy job skipped) changed nothing: the run before it decides.
  const refused = listedRun(22, B, { conclusion: 'failure' });
  assert.equal(await canaryWidenProblem(widenSrc({ production: [refused, listedRun(20, A)] }), { sha: A, currentRunId: '30' }), null);
  why = await canaryWidenProblem(widenSrc({ production: [refused, listedRun(20, A)] }), { sha: B, currentRunId: '30' });
  assert.match(why, new RegExp(`released ${A}`));
  // A newer run whose deploy job ran and then failed or was cancelled may have rolled production
  // back by itself, whichever commit it was for.
  for (const [commit, deployConclusion, runConclusion] of [[B, 'failure', 'failure'], [A, 'failure', 'failure'], [B, 'cancelled', 'cancelled'], [B, 'success', 'failure']]) {
    why = await canaryWidenProblem(widenSrc({
      production: [listedRun(22, commit, { conclusion: runConclusion }), listedRun(20, A)],
      jobs: { 22: [{ name: 'gate', conclusion: 'success' }, { name: 'deploy', conclusion: deployConclusion }] },
    }), { sha: A, currentRunId: '30' });
    assert.match(why ?? '', /production run 22 ran its deploy job and did not succeed/, `${commit === A ? 'same' : 'other'} commit, deploy ${deployConclusion}`);
  }
  // Only the job named deploy counts.
  assert.equal(await canaryWidenProblem(widenSrc({
    production: [refused, listedRun(20, A)],
    jobs: { 22: [{ name: 'build', conclusion: 'failure' }, { name: 'deploy', conclusion: 'skipped' }] },
  }), { sha: A, currentRunId: '30' }), null);
  // No successful production run at all.
  assert.match(await canaryWidenProblem(widenSrc({ production: [listedRun(20, A, { conclusion: 'failure' })] }), { sha: A, currentRunId: '30' }), /no earlier production run succeeded/);
  assert.match(await canaryWidenProblem(widenSrc(), { sha: A, currentRunId: '30' }), /no earlier production run succeeded/);
});

test('canary: a rollback run after the last good production run stops the widening, whatever its result', async () => {
  const A = C(1);
  const production = [listedRun(20, A)];
  for (const conclusion of ['success', 'failure', 'cancelled', null]) {
    const rollbacks = [listedRun(21, A, { conclusion, status: conclusion ? 'completed' : 'in_progress', display_title: 'rollback' })];
    const why = await canaryWidenProblem(widenSrc({ production, rollbacks }), { sha: A, currentRunId: '30' });
    assert.match(why ?? '', /rollback run \(21\) ran after it/, `rollback ${conclusion}`);
  }
  // A rollback that finished before the canary's run started is history.
  const older = [listedRun(10, A, { display_title: 'rollback' })];
  assert.equal(await canaryWidenProblem(widenSrc({ production, rollbacks: older }), { sha: A, currentRunId: '30' }), null);
  // A rollback that started before the canary's run but finished after it still counts.
  const straddling = [listedRun(10, A, { display_title: 'rollback', updated_at: '2026-12-07T10:25:00Z' })];
  assert.match(await canaryWidenProblem(widenSrc({ production, rollbacks: straddling }), { sha: A, currentRunId: '30' }), /rollback run \(10\)/);
  // A rollback with no readable time counts as after: never assume it is old.
  const undated = [listedRun(10, A, { created_at: 'x', updated_at: undefined })];
  assert.match(await canaryWidenProblem(widenSrc({ production, rollbacks: undated }), { sha: A, currentRunId: '30' }), /rollback run/);
});

test('canary: a production run that was re-run counts by its first attempt', async () => {
  const A = C(1);
  // Its latest attempt (a refused re-run) failed, but the first attempt shipped A.
  const production = [listedRun(20, A, { run_attempt: 2, conclusion: 'failure' })];
  assert.equal(await canaryWidenProblem(widenSrc({ production, attempts: { 20: { status: 'completed', conclusion: 'success' } } }), { sha: A, currentRunId: '30' }), null);
  // The re-run is still waiting for the production group, but the first attempt finished: it counts.
  const waiting = [listedRun(20, A, { run_attempt: 2, status: 'queued', conclusion: null })];
  assert.equal(await canaryWidenProblem(widenSrc({ production: waiting, attempts: { 20: { status: 'completed', conclusion: 'success' } } }), { sha: A, currentRunId: '30' }), null);
  // And the other way round: a failed first attempt is not rescued by a later one.
  const rerun = [listedRun(20, A, { run_attempt: 2, conclusion: 'success' })];
  assert.match(await canaryWidenProblem(widenSrc({ production: rerun, attempts: { 20: { status: 'completed', conclusion: 'failure' } } }), { sha: A, currentRunId: '30' }), /no earlier production run succeeded/);
  // A first attempt that cannot be read proves nothing either way.
  assert.match(await canaryWidenProblem(widenSrc({ production: rerun }), { sha: A, currentRunId: '30' }), /could not read the first attempt of production run 20/);
});

test('client: workflow runs come from the hand-started runs of one workflow file on one branch', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(new URL(url).pathname + new URL(url).search);
    const body = { workflow_runs: [{ id: 7, status: 'completed', conclusion: 'success', run_attempt: 1, created_at: 'c', updated_at: 'u', display_title: 't', extra: 1 }] };
    return { ok: true, status: 200, json: async () => body, headers: { get: () => null } };
  };
  const gh = createGhClient({ token: 't', repo: 'o/r', fetchImpl });
  assert.deepEqual(await gh.workflowRuns('deploy-production.yml', 'main'), [{ id: '7', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: 'c', updated_at: 'u', display_title: 't' }]);
  assert.deepEqual(seen, ['/repos/o/r/actions/workflows/deploy-production.yml/runs?branch=main&event=workflow_dispatch&per_page=50']);
});

test('CLI --canary-live: exit 0 when production runs the commit, 1 with the reason when not, 2 on bad input or API failure', async () => {
  const A = C(1);
  const B = C(2);
  const asked = [];
  const gh = {
    workflowRuns: async (file, branch) => { asked.push(`${file}@${branch}`); return file === 'deploy-production.yml' ? [listedRun(20, A)] : []; },
    run: async () => null,
  };
  const env = { GITHUB_RUN_ID: '30' };
  let c = capture();
  assert.equal(await main(['--canary-live', '--sha', A, '--default-branch', 'main'], { gh, env, ...c }), 0, c.out.join('\n'));
  assert.deepEqual(asked, ['deploy-production.yml@main', 'rollback.yml@main']);
  assert.match(c.out.join('\n'), new RegExp(`Production still runs ${A}`));
  c = capture();
  assert.equal(await main(['--canary-live', '--sha', B, '--default-branch', 'main'], { gh, env, ...c }), 1);
  assert.match(c.out.join('\n'), new RegExp(`released ${A}, not ${B}`));
  // A newer failed run is looked up by its first attempt's jobs.
  const failedSince = {
    workflowRuns: async (file) => (file === 'deploy-production.yml' ? [listedRun(22, B, { conclusion: 'failure' }), listedRun(20, A)] : []),
    run: async () => null,
    runJobs: async (id) => { asked.push(`jobs ${id}`); return [{ name: 'deploy', conclusion: 'failure' }]; },
  };
  c = capture();
  assert.equal(await main(['--canary-live', '--sha', A, '--default-branch', 'main'], { gh: failedSince, env, ...c }), 1, c.out.join('\n'));
  assert.ok(asked.includes('jobs 22'));
  assert.match(c.out.join('\n'), /production run 22 ran its deploy job/);
  for (const bad of [['--canary-live', '--sha', 'abc', '--default-branch', 'main'], ['--canary-live', '--sha', A], ['--canary-live', '--sha', A, '--default-branch', 'main', '--x', 'y']]) {
    c = capture();
    assert.equal(await main(bad, { gh, env, ...c }), 2, bad.join(' '));
  }
  c = capture();
  assert.equal(await main(['--canary-live', '--sha', A, '--default-branch', 'main'], { gh: { ...gh, workflowRuns: async () => { throw new Error('GitHub answered 500'); } }, env, ...c }), 2, 'an API error never lets a step widen');
  c = capture();
  assert.equal(await main(['--canary-live', '--sha', A, '--default-branch', 'main'], { env: {}, fetchImpl: async () => { throw new Error('no network'); }, ...c }), 2, 'no token: refused');
});
