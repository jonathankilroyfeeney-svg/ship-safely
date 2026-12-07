import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planProtection, detectPlan, applyCalls, resolveChecks } from '../skills/ship-safely/scripts/apply-protection.mjs';

const base = { owner: 'octo', repo: 'app', requiredChecks: ['ci', 'security'], userId: 42 };
const plan = (o) => planProtection({ ...base, ...o });
const has = (r, method, re) => r.calls.some((c) => c.method === method && re.test(c.path));
const envCalls = (r) => r.calls.filter((c) => /\/environments\//.test(c.path));
const ruleset = (r) => r.calls.find((c) => /\/rulesets$/.test(c.path));

test('public free gets a ruleset and both environments', () => {
  const r = plan({ visibility: 'public', plan: 'free' });
  assert.equal(r.enforcement, 'protection');
  assert.ok(ruleset(r));
  assert.ok(has(r, 'PUT', /environments\/staging$/));
  assert.ok(has(r, 'PUT', /environments\/production$/));
  const prod = r.calls.find((c) => c.path.endsWith('environments/production'));
  assert.deepEqual(prod.body.reviewers, [{ type: 'User', id: 42 }]);
  assert.equal(prod.body.prevent_self_review, false);
});

test('private free gets gate and no API calls that would 403', () => {
  const r = plan({ visibility: 'private', plan: 'free' });
  assert.equal(r.enforcement, 'gate');
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0].path, /\/labels$/);
  assert.equal(envCalls(r).length, 0);
  assert.equal(ruleset(r), undefined);
});

test('private pro gets protection plus environments without reviewers', () => {
  const r = plan({ visibility: 'private', plan: 'pro' });
  assert.equal(r.enforcement, 'protection');
  const prod = r.calls.find((c) => c.path.endsWith('environments/production'));
  assert.ok(prod);
  assert.equal(prod.body.reviewers, undefined);
  assert.ok(r.notes.some((n) => /reviewer/i.test(n)));
});

test('private pro uses classic branch protection with the exact body and no ruleset', () => {
  const r = plan({ visibility: 'private', plan: 'pro' });
  assert.equal(r.calls.some((c) => /\/rulesets$/.test(c.path)), false);
  const c = r.calls.filter((x) => /\/branches\//.test(x.path));
  assert.equal(c.length, 1);
  assert.equal(c[0].method, 'PUT');
  assert.equal(c[0].path, 'repos/octo/app/branches/main/protection');
  assert.deepEqual(c[0].body, {
    required_status_checks: { strict: false, checks: [{ context: 'ci', app_id: 15368 }, { context: 'security', app_id: 15368 }] },
    enforce_admins: false,
    required_pull_request_reviews: { required_approving_review_count: 0 },
    restrictions: null,
    required_linear_history: false,
    allow_force_pushes: false,
    allow_deletions: false,
  });
});

const hotfix = (r) => r.calls.find((c) => /\/rulesets$/.test(c.path) && c.body.name === 'ship-safely hotfix');
const HOTFIX_BODY = {
  name: 'ship-safely hotfix', target: 'branch', enforcement: 'active',
  bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
  conditions: { ref_name: { include: ['refs/heads/hotfix/*'], exclude: [] } },
  rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }],
};

test('hotfix ruleset is present with the exact body for public, team and enterprise', () => {
  for (const [visibility, p] of [['public', 'free'], ['private', 'team'], ['private', 'enterprise']]) {
    const h = hotfix(plan({ visibility, plan: p }));
    assert.ok(h, `${visibility}/${p}`);
    assert.equal(h.method, 'POST');
    assert.equal(h.path, 'repos/octo/app/rulesets');
    assert.deepEqual(h.body, HOTFIX_BODY);
  }
});

test('hotfix ruleset is absent for pro and free, and their notes state the exposure', () => {
  const pro = plan({ visibility: 'private', plan: 'pro' });
  assert.equal(hotfix(pro), undefined, 'pro');
  // Pro: staging secrets reach hotfix/*, which the plan cannot restrict; production stays on the default branch.
  assert.ok(pro.notes.some((n) => /write access/i.test(n) && /hotfix\//.test(n) && /staging secrets/i.test(n) && /Production secrets stay on the default branch/.test(n)), 'pro');
  const free = plan({ visibility: 'private', plan: 'free' });
  assert.equal(hotfix(free), undefined, 'free');
  // Free: every deploy secret is a repository secret, so ANY branch with a changed workflow reads them.
  assert.ok(free.notes.some((n) => /write access/i.test(n) && /any branch/i.test(n) && /repository secrets?/i.test(n) && /production secrets/i.test(n)), 'free');
  assert.ok(!free.notes.some((n) => /hotfix\/ branch with a changed workflow/i.test(n)), 'free must not understate the exposure as hotfix/-only');
});

test('only staging takes hotfix/*; production deploys from the default branch only', () => {
  const r = plan({ visibility: 'private', plan: 'pro' });
  assert.ok(r.calls.some((c) => c.path.endsWith('environments/staging/deployment-branch-policies') && c.body.name === 'hotfix/*'));
  assert.ok(!r.calls.some((c) => c.path.endsWith('environments/production/deployment-branch-policies') && c.body.name === 'hotfix/*'));
});

test('resolveChecks: web app gets all four', () => {
  assert.deepEqual(resolveChecks({ load: () => ({ app: { kind: 'web' } }) }), ['ci', 'security', 'qa', 'stress']);
});
test('resolveChecks: mobile-only gets ci and security', () => {
  assert.deepEqual(resolveChecks({ load: () => ({ app: { kind: 'mobile-ota' } }) }), ['ci', 'security']);
});
test('resolveChecks: stress disabled drops stress', () => {
  assert.deepEqual(resolveChecks({ load: () => ({ app: { kind: 'server' }, stress: { enabled: false } }) }), ['ci', 'security', 'qa']);
});
test('resolveChecks: --checks overrides the config', () => {
  assert.deepEqual(resolveChecks({ override: 'ci, qa', load: () => ({ app: { kind: 'web' } }) }), ['ci', 'qa']);
});
test('resolveChecks: unreadable config fails closed to all four', () => {
  assert.deepEqual(resolveChecks({ load: () => null }), ['ci', 'security', 'qa', 'stress']);
});

test('private team gets protection but no required reviewer', () => {
  const r = plan({ visibility: 'private', plan: 'team' });
  assert.equal(r.enforcement, 'protection');
  assert.ok(ruleset(r));
  const prod = r.calls.find((c) => c.path.endsWith('environments/production'));
  assert.equal(prod.body.reviewers, undefined);
});

test('private enterprise gets protection and a required reviewer', () => {
  const r = plan({ visibility: 'private', plan: 'enterprise' });
  const prod = r.calls.find((c) => c.path.endsWith('environments/production'));
  assert.deepEqual(prod.body.reviewers, [{ type: 'User', id: 42 }]);
});

test('unknown plan is treated as free', () => {
  const r = plan({ visibility: 'private', plan: 'unknown' });
  assert.equal(r.enforcement, 'gate');
  assert.equal(envCalls(r).length, 0);
});

test('every case creates the staging-verified label', () => {
  for (const [visibility, p] of [['public', 'free'], ['private', 'free'], ['private', 'pro'], ['private', 'team'], ['private', 'enterprise'], ['private', 'unknown']]) {
    const r = plan({ visibility, plan: p });
    const l = r.calls.find((c) => c.method === 'POST' && /\/labels$/.test(c.path));
    assert.ok(l, `${visibility}/${p}`);
    assert.equal(l.body.name, 'staging-verified');
  }
});

test('notes say the gate is weaker than branch protection', () => {
  const r = plan({ visibility: 'private', plan: 'free' });
  assert.ok(r.notes.some((n) => /weaker than branch protection/i.test(n)));
});

test('ruleset requires a PR and each check pinned to the GitHub Actions app', () => {
  const rs = ruleset(plan({ visibility: 'public', plan: 'free', requiredChecks: ['ci', 'security', 'qa'] })).body;
  assert.deepEqual(rs.conditions.ref_name.include, ['refs/heads/main']);
  assert.ok(rs.rules.some((x) => x.type === 'pull_request'));
  const sc = rs.rules.find((x) => x.type === 'required_status_checks');
  assert.deepEqual(sc.parameters.required_status_checks, [
    { context: 'ci', integration_id: 15368 },
    { context: 'security', integration_id: 15368 },
    { context: 'qa', integration_id: 15368 },
  ]);
  assert.ok(!rs.rules.some((x) => x.type === 'required_linear_history'));
  assert.ok(!JSON.stringify(rs).includes('squash'));
});

test('staging deploys from the default branch and hotfix branches, production from the default branch', () => {
  const r = plan({ visibility: 'public', plan: 'free', defaultBranch: 'trunk' });
  for (const [env, expected] of [['staging', ['trunk', 'hotfix/*']], ['production', ['trunk']]]) {
    const put = r.calls.find((c) => c.method === 'PUT' && c.path.endsWith(`environments/${env}`));
    assert.deepEqual(put.body.deployment_branch_policy, { protected_branches: false, custom_branch_policies: true });
    const pats = r.calls.filter((c) => c.path.endsWith(`environments/${env}/deployment-branch-policies`)).map((c) => c.body.name);
    assert.deepEqual(pats, expected, env);
  }
  assert.ok(r.notes.some((n) => /Production only deploys from trunk/.test(n)));
  assert.deepEqual(ruleset(r).body.conditions.ref_name.include, ['refs/heads/trunk']);
});

test('no required checks means no status-check rule, with a note', () => {
  const r = plan({ visibility: 'public', plan: 'free', requiredChecks: [] });
  assert.ok(!ruleset(r).body.rules.some((x) => x.type === 'required_status_checks'));
  assert.ok(r.notes.some((n) => /no required checks/i.test(n)));
});

test('notes say production approvals can be self-approved', () => {
  const r = plan({ visibility: 'public', plan: 'free' });
  assert.ok(r.notes.some((n) => /approve your own/i.test(n)));
});

const fakeGh = (map) => async (args, input) => {
  const key = args.join(' ');
  for (const [k, v] of Object.entries(map)) if (key.includes(k)) return typeof v === 'function' ? v(args, input) : v;
  throw new Error(`unexpected gh ${key}`);
};

test('detectPlan: user-owned repo reads the user plan', async () => {
  const run = fakeGh({
    'repos/{owner}/{repo}': JSON.stringify({ private: true, default_branch: 'main', name: 'app', owner: { login: 'octo', type: 'User' } }),
    'api user': JSON.stringify({ id: 42, login: 'octo', plan: { name: 'pro' } }),
  });
  const d = await detectPlan(run);
  assert.deepEqual([d.visibility, d.plan, d.owner, d.repo, d.userId, d.defaultBranch], ['private', 'pro', 'octo', 'app', 42, 'main']);
});

test('detectPlan: org-owned repo reads the org plan', async () => {
  const run = fakeGh({
    'repos/{owner}/{repo}': JSON.stringify({ private: true, default_branch: 'main', name: 'app', owner: { login: 'acme', type: 'Organization' } }),
    'api user': JSON.stringify({ id: 42, plan: { name: 'pro' } }),
    'orgs/acme': JSON.stringify({ plan: { name: 'team' } }),
  });
  assert.equal((await detectPlan(run)).plan, 'team');
});

test('detectPlan: unreadable org plan is unknown and noted', async () => {
  const run = fakeGh({
    'repos/{owner}/{repo}': JSON.stringify({ private: true, default_branch: 'main', name: 'app', owner: { login: 'acme', type: 'Organization' } }),
    'api user': JSON.stringify({ id: 42, plan: { name: 'pro' } }),
    'orgs/acme': () => { throw new Error('403'); },
  });
  const d = await detectPlan(run);
  assert.equal(d.plan, 'unknown');
  assert.match(d.note, /free/i);
});

test('applyCalls: existing label is fine, ruleset updated by name, bodies sent on stdin', async () => {
  const seen = [];
  const run = async (args, input) => {
    seen.push({ args, input });
    const key = args.join(' ');
    if (key.includes('POST') && key.endsWith('/labels')) throw Object.assign(new Error('already_exists'), { stderr: 'Validation Failed already_exists' });
    if (key === 'api repos/octo/app/rulesets') return JSON.stringify([{ id: 7, name: 'ship-safely' }]);
    return '{}';
  };
  const r = plan({ visibility: 'public', plan: 'free' });
  await applyCalls(r.calls, run);
  const put = seen.find((s) => s.args.includes('repos/octo/app/rulesets/7'));
  assert.ok(put && put.args.includes('PUT'));
  const method = (s) => s.args[s.args.indexOf('-X') + 1];
  assert.ok(seen.some((s) => method(s) === 'POST' && s.args.includes('repos/octo/app/rulesets') && JSON.parse(s.input).name === 'ship-safely hotfix'), 'hotfix ruleset is created');
  assert.ok(!seen.some((s) => method(s) === 'POST' && s.args.includes('repos/octo/app/rulesets') && JSON.parse(s.input).name === 'ship-safely'), 'main ruleset is not duplicated');
  assert.equal(method(put), 'PUT');
  const withBody = seen.filter((s) => s.input);
  assert.ok(withBody.length > 0);
  for (const s of withBody) { assert.ok(s.args.includes('--input') && s.args.includes('-')); JSON.parse(s.input); }
});

test('applyCalls: creates the ruleset when none exists', async () => {
  const seen = [];
  const run = async (args) => { seen.push(args.join(' ')); return args.join(' ') === 'api repos/octo/app/rulesets' ? '[]' : '{}'; };
  await applyCalls(plan({ visibility: 'public', plan: 'free' }).calls, run);
  assert.equal(seen.filter((s) => s === 'api -X POST repos/octo/app/rulesets --input -').length, 3, 'branch, hotfix and tag rulesets');
  assert.ok(!seen.some((s) => s.startsWith('api -X PUT') && /rulesets/.test(s)));
});

test('ruleset plans say only admins can create or change hotfix branches', () => {
  for (const [v, p] of [['public', 'free'], ['private', 'team'], ['private', 'enterprise']]) {
    const r = plan({ visibility: v, plan: p });
    assert.ok(r.notes.some((n) => /Only repository admins/.test(n) && /hotfix\//.test(n)), `${v}/${p}`);
    assert.ok(!r.notes.some((n) => /anyone with write access/i.test(n)), `${v}/${p}`);
  }
});

test('exactly two environments, staging and production, wherever environments exist', () => {
  for (const [visibility, p] of [['public', 'free'], ['private', 'pro'], ['private', 'team'], ['private', 'enterprise']]) {
    const r = plan({ visibility, plan: p });
    const envs = r.calls.filter((c) => c.method === 'PUT' && /\/environments\/[^/]+$/.test(c.path)).map((c) => c.path.split('/').pop());
    assert.deepEqual(envs, ['staging', 'production'], `${visibility}/${p}`);
    // A reviewer-less environment holding production credentials would bypass the production reviewer.
    assert.ok(!r.calls.some((c) => /production-rollback/.test(c.path)), `${visibility}/${p}: calls`);
    assert.ok(!r.notes.some((n) => /production-rollback|rollback environment/i.test(n)), `${visibility}/${p}: notes`);
  }
  for (const p of ['free', 'unknown']) {
    const r = plan({ visibility: 'private', plan: p });
    assert.ok(!r.calls.some((c) => /\/environments\//.test(c.path)), p);
  }
});

const tagRuleset = (r) => r.calls.find((c) => /\/rulesets$/.test(c.path) && c.body.name === 'ship-safely release tags');
const TAG_BODY = {
  name: 'ship-safely release tags', target: 'tag', enforcement: 'active',
  bypass_actors: [
    { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' },
    { actor_id: 15368, actor_type: 'Integration', bypass_mode: 'always' },
  ],
  conditions: { ref_name: { include: ['refs/tags/v*', 'refs/tags/rolled-back/*'], exclude: [] } },
  rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }],
};

test('release tags and rolled-back markers get a tag ruleset wherever rulesets exist, with the residual risk named', () => {
  for (const [visibility, p] of [['public', 'free'], ['private', 'team'], ['private', 'enterprise']]) {
    const r = plan({ visibility, plan: p });
    const t = tagRuleset(r);
    assert.ok(t, `${visibility}/${p}`);
    assert.equal(t.method, 'POST');
    assert.equal(t.path, 'repos/octo/app/rulesets');
    assert.deepEqual(t.body, TAG_BODY);
    assert.ok(r.notes.some((n) => /release tags \(v\*\)/.test(n) && /GitHub Actions exception covers every workflow run/.test(n) && /reviewing workflow changes/.test(n)), `${visibility}/${p}: residual risk`);
  }
  for (const p of ['pro', 'free']) {
    const r = plan({ visibility: 'private', plan: p });
    assert.equal(tagRuleset(r), undefined, p);
  }
  assert.ok(plan({ visibility: 'private', plan: 'pro' }).notes.some((n) => /cannot protect tags/.test(n)), 'pro says tags are unprotected');
});

test('approval and CODEOWNERS advice: always in the notes, and first when the repo has collaborators', () => {
  for (const [visibility, p] of [['public', 'free'], ['private', 'pro'], ['private', 'team']]) {
    const r = plan({ visibility, plan: p });
    assert.ok(r.notes.some((n) => /require at least 1 approval/.test(n) && /CODEOWNERS/.test(n) && /required checks cannot tell apart/.test(n)), `${visibility}/${p}`);
    assert.doesNotMatch(r.notes[0], /people with access/, 'no count line when unknown');
  }
  const solo = plan({ visibility: 'public', plan: 'free', collaborators: 1 });
  assert.doesNotMatch(solo.notes[0], /people with access/);
  const team = plan({ visibility: 'public', plan: 'free', collaborators: 3 });
  assert.match(team.notes[0], /has 3 people with access\. Require at least 1 approving review on main and add a CODEOWNERS entry for \.github\//);
});

test('detectPlan counts collaborators, and an unreadable list is unknown', async () => {
  const repoJson = JSON.stringify({ private: true, default_branch: 'main', name: 'app', owner: { login: 'octo', type: 'User' } });
  const user = JSON.stringify({ id: 42, plan: { name: 'pro' } });
  let d = await detectPlan(fakeGh({ 'collaborators': JSON.stringify([{ login: 'a' }, { login: 'b' }]), 'repos/{owner}/{repo}': repoJson, 'api user': user }));
  assert.equal(d.collaborators, 2);
  d = await detectPlan(fakeGh({ 'collaborators': () => { throw new Error('403'); }, 'repos/{owner}/{repo}': repoJson, 'api user': user }));
  assert.equal(d.collaborators, null);
});

test('notes say what taking a release out of the trusted set can do, on every plan', () => {
  const combos = [['public', 'free'], ['private', 'free'], ['private', 'pro'], ['private', 'team'], ['private', 'enterprise'], ['private', 'unknown']];
  for (const [visibility, p] of combos) {
    const n = plan({ visibility, plan: p }).notes.find((x) => /trusted set/.test(x)) ?? '';
    const where = `${visibility}/${p}`;
    for (const how of [/rolled-back\/\* marker/, /move or delete its tag/, /Release text/, /deploy-production run/]) assert.match(n, how, `${where}: names ${how}`);
    assert.match(n, /changes what gets rolled back/, `${where}: rollback target`);
    assert.match(n, /unmerged hotfix is live/, `${where}: hotfix`);
    assert.match(n, /undo it/, `${where}: hotfix undone`);
    assert.match(n, /no further than what any writer can already do by merging a workflow change/, `${where}: not an escalation`);
    assert.match(n, /same protections/, `${where}: same protections`);
    assert.doesNotMatch(n, /nuisance/, where);
  }
});
