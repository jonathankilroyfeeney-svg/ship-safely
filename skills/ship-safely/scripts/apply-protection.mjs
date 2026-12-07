#!/usr/bin/env node
// GitHub protection for ship-safely: rulesets, environments and the staging-verified label,
// shaped by what the repo's GitHub plan allows.
// Usage: node apply-protection.mjs [--checks ci,security,...] [--project <dir>] [--apply]
// Dry run by default: prints the calls and notes. --apply runs them through `gh api`.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requiredChecksFor, loadConfig } from '../templates/ci-scripts/release-gate.mjs';

const ACTIONS_APP_ID = 15368; // the GitHub Actions app: a commit status from elsewhere cannot satisfy a pinned check
const RULESET_NAME = 'ship-safely';
const HOTFIX_RULESET_NAME = 'ship-safely hotfix';
const TAG_RULESET_NAME = 'ship-safely release tags';
const LABEL = 'staging-verified';
const PAID = new Set(['pro', 'team', 'enterprise']);

/**
 * Decide what to set up. Rules checked against GitHub's docs (see references/github-plan-limits.md):
 *  - public repos get rulesets, environments, branch policies and required reviewers on every plan
 *  - private repos: Free gets none of them; Pro gets classic branch protection (no rulesets) and
 *    environments with branch policies; Team gets rulesets and environments; neither gets
 *    required reviewers. Only Enterprise gets required reviewers on private repos.
 *  - production deploys only from the default branch (deploy-production and rollback always run
 *    there; a hotfix is passed as a commit). staging also takes hotfix/* (a hotfix is staged by a
 *    hand run on its branch).
 * `collaborators` (people with access, null if unknown) adds the approval and CODEOWNERS advice.
 */
export function planProtection({ owner, repo, visibility, plan, requiredChecks = [], defaultBranch = 'main', userId, collaborators = null } = {}) {
  const isPublic = visibility === 'public';
  const p = String(plan ?? 'unknown').toLowerCase();
  const paid = PAID.has(p);
  const classic = !isPublic && p === 'pro'; // private Pro: classic branch protection, not rulesets
  const rulesets = isPublic || p === 'team' || p === 'enterprise';
  const environments = isPublic || paid;
  const reviewers = isPublic || p === 'enterprise';
  const r = `repos/${owner}/${repo}`;
  const calls = [];
  const notes = [];

  calls.push({
    method: 'POST', path: `${r}/labels`,
    body: { name: LABEL, color: '0e8a16', description: 'Staging was checked and signed off before this change went to production' },
  });

  if (rulesets) {
    const rules = [
      { type: 'pull_request', parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false } },
      { type: 'deletion' },
      { type: 'non_fast_forward' },
    ];
    if (requiredChecks.length) {
      rules.push({
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: requiredChecks.map((context) => ({ context, integration_id: ACTIONS_APP_ID })),
        },
      });
    } else notes.push('No required checks were given, so the ruleset requires a pull request but no passing checks.');
    calls.push({
      method: 'POST', path: `${r}/rulesets`,
      body: {
        name: RULESET_NAME, target: 'branch', enforcement: 'active', bypass_actors: [],
        conditions: { ref_name: { include: [`refs/heads/${defaultBranch}`], exclude: [] } },
        rules,
      },
    });
  }

  if (rulesets) {
    // Hotfix branches reach the staging secrets through the staging environment policy, and a
    // hotfix is released from them, so only admins may create or change them.
    calls.push({
      method: 'POST', path: `${r}/rulesets`,
      body: {
        name: HOTFIX_RULESET_NAME, target: 'branch', enforcement: 'active',
        bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
        conditions: { ref_name: { include: ['refs/heads/hotfix/*'], exclude: [] } },
        rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }],
      },
    });
    // Release tags decide what "the live release" and the rollback target are, and rolled-back/*
    // markers retire releases. Only admins and GitHub Actions workflows (deploy-production tags
    // releases, rollback marks them) may create, move or delete them.
    calls.push({
      method: 'POST', path: `${r}/rulesets`,
      body: {
        name: TAG_RULESET_NAME, target: 'tag', enforcement: 'active',
        bypass_actors: [
          { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' },
          { actor_id: ACTIONS_APP_ID, actor_type: 'Integration', bypass_mode: 'always' },
        ],
        conditions: { ref_name: { include: ['refs/tags/v*', 'refs/tags/rolled-back/*'], exclude: [] } },
        rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }],
      },
    });
  }

  if (classic) {
    calls.push({
      method: 'PUT', path: `${r}/branches/${defaultBranch}/protection`,
      body: {
        required_status_checks: requiredChecks.length
          ? { strict: false, checks: requiredChecks.map((context) => ({ context, app_id: ACTIONS_APP_ID })) }
          : null,
        enforce_admins: false,
        required_pull_request_reviews: { required_approving_review_count: 0 },
        restrictions: null,
        required_linear_history: false,
        allow_force_pushes: false,
        allow_deletions: false,
      },
    });
    if (!requiredChecks.length) notes.push('No required checks were given, so branch protection requires a pull request but no passing checks.');
  }

  if (environments) {
    // Exactly two environments. The automatic rollback runs inside the approved production job, so
    // no environment without a reviewer ever holds production credentials.
    for (const env of ['staging', 'production']) {
      const body = { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
      if (env === 'production' && reviewers && userId != null) {
        body.reviewers = [{ type: 'User', id: userId }];
        body.prevent_self_review = false;
      }
      calls.push({ method: 'PUT', path: `${r}/environments/${env}`, body });
      for (const name of env === 'production' ? [defaultBranch] : [defaultBranch, 'hotfix/*']) {
        calls.push({ method: 'POST', path: `${r}/environments/${env}/deployment-branch-policies`, body: { name, type: 'branch' } });
      }
    }
  }

  if (rulesets || classic) {
    notes.push(`Enforced by GitHub: changes reach ${defaultBranch} only through a pull request${requiredChecks.length ? ` with ${requiredChecks.join(', ')} passing (pinned to GitHub Actions)` : ''}. Hotfixes can still be merged back with a merge commit.`);
    if (rulesets) {
      notes.push('Only repository admins can create or change hotfix/* branches (a second ruleset), so a writer cannot push a changed workflow there to reach the staging secrets.');
      notes.push('Only repository admins and GitHub Actions workflows can create, move or delete release tags (v*) and rolled-back/* markers (a third ruleset). That GitHub Actions exception covers every workflow run, so a writer who changes a workflow on their own branch can still create such a tag and a GitHub Release with it; only reviewing workflow changes closes that. So the workflows ignore such a tag rather than trust it: a release tag counts only when its GitHub Release was published by a successful deploy-production run that ran a commit in the history of the default branch and released exactly that tag and commit (the setup baseline comes from such a run too).');
    } else {
      notes.push('Your plan cannot restrict hotfix/* branches, so anyone with write access can push a hotfix/ branch with a changed workflow and reach the staging secrets. Production secrets stay on the default branch.');
      notes.push('Your plan cannot protect tags, so anyone with write access can create or move release tags (v*) and rolled-back/* markers, which decide what counts as the live release and the rollback target.');
    }
    notes.push(`Production only deploys from ${defaultBranch} (deploy-production and rollback refuse to run anywhere else, and a hotfix is released from ${defaultBranch} by its commit). Staging deploys from ${defaultBranch} and hotfix/* branches. A changed workflow on another branch cannot use their secrets.`);
    notes.push(`A pull request needs no approval, so any single writer can merge a change to a workflow into ${defaultBranch} and then reach production secrets; the same is true of a workflow job named like a required check, which GitHub's own required checks cannot tell apart. Once other people can write to this repository, require at least 1 approval and add a CODEOWNERS entry for .github/ (for example "/.github/ @your-name") with "Require review from Code Owners".`);
    if (reviewers) {
      if (userId != null) notes.push('Production needs your approval before it deploys. Self-review is allowed on purpose: as a solo developer you approve your own deploys.');
      else notes.push('Production has no required reviewer because your GitHub user id was not available.');
    } else {
      notes.push('Your plan has no required reviewers on private repos, so production is not paused for approval by GitHub. The release gate and your sign-off in the chat are the check.');
    }
  } else {
    notes.push('Your GitHub plan has no branch protection or environments for private repos, so ship-safely uses its pipeline gate instead. This is weaker than branch protection: the gate refuses to deploy an unverified change, but someone with write access can still push to the default branch directly.');
    notes.push('On this plan every deploy secret is a repository secret, so anyone with write access can push any branch with a changed workflow and read the production secrets. Give write access only to people you trust with production.');
    notes.push('No environments were created. Keep deploy secrets as ordinary repository secrets, and upgrade the plan or make the repo public if you want GitHub to enforce this.');
  }
  notes.push(`A writer can still take a real release out of the trusted set that decides the live release and the rollback target: forge a rolled-back/* marker, move or delete its tag, edit its GitHub Release text, or delete its deploy-production run. That cannot put unreviewed code into production, but it changes what gets rolled back (rollback.yml with no tag and the automatic rollback aim at an older release), and while an unmerged hotfix is live, a later release from ${defaultBranch} can undo it. Deleting a rolled-back/* marker makes a known-bad release a rollback target again. This goes no further than what any writer can already do by merging a workflow change, and the same protections cover it: at least 1 approval and a CODEOWNERS entry for .github/ once others can write. The workflows log every tag they skip and why.`);
  if (p === 'unknown' && !isPublic) notes.push('The plan could not be read, so it was treated as Free (the most restrictive).');
  if (Number.isInteger(collaborators) && collaborators > 1) {
    notes.unshift(`This repository has ${collaborators} people with access. Require at least 1 approving review on ${defaultBranch} and add a CODEOWNERS entry for .github/, so no single writer can change a workflow and reach production secrets alone.`);
  }
  notes.push(`The label ${LABEL} is created so Claude can mark a merged pull request after you sign off on staging.`);

  return { enforcement: rulesets || classic ? 'protection' : 'gate', calls, notes };
}

/** Run gh with args (no shell); body, if any, goes on stdin. Resolves with stdout. */
export function execGh(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(`gh ${args.join(' ')} failed: ${err.trim() || out.trim()}`), { stderr: err, stdout: out }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/** Read visibility, owner, default branch and plan. Org-owned repos use the org plan. */
export async function detectPlan(run = execGh) {
  const repo = JSON.parse(await run(['api', 'repos/{owner}/{repo}']));
  const user = JSON.parse(await run(['api', 'user']));
  const orgOwned = repo.owner?.type === 'Organization';
  let plan = user.plan?.name ?? 'unknown';
  let note;
  if (orgOwned) {
    try {
      plan = JSON.parse(await run(['api', `orgs/${repo.owner.login}`])).plan?.name ?? 'unknown';
    } catch {
      plan = 'unknown';
    }
    if (plan === 'unknown') note = 'The organization plan could not be read, so it is treated as free (the most restrictive).';
  }
  // People with access (for the approval advice). Only the count matters; unreadable = unknown.
  let collaborators = null;
  try {
    const list = JSON.parse(await run(['api', 'repos/{owner}/{repo}/collaborators?per_page=100']));
    if (Array.isArray(list)) collaborators = list.length;
  } catch { /* not allowed or not available: no advice line */ }
  return {
    visibility: repo.private ? 'private' : 'public',
    plan: String(plan).toLowerCase(),
    owner: repo.owner?.login,
    repo: repo.name,
    defaultBranch: repo.default_branch ?? 'main',
    userId: user.id,
    collaborators,
    ...(note ? { note } : {}),
  };
}

const TOLERATED = /already_exists|already exists|Validation Failed|422/i;

/** Run the planned calls. Label and branch-policy duplicates are fine; the ruleset is updated by name. */
export async function applyCalls(calls, run = execGh) {
  const results = [];
  for (const c of calls) {
    let { method, path } = c;
    if (method === 'POST' && /\/rulesets$/.test(path)) {
      const existing = JSON.parse(await run(['api', path]));
      const found = Array.isArray(existing) ? existing.find((x) => x.name === c.body.name) : undefined;
      if (found) { method = 'PUT'; path = `${path}/${found.id}`; }
    }
    try {
      await run(['api', '-X', method, path, '--input', '-'], JSON.stringify(c.body));
      results.push({ method, path, ok: true });
    } catch (e) {
      const tolerated = method === 'POST' && /\/(labels|deployment-branch-policies)$/.test(path) && TOLERATED.test(`${e.stderr ?? ''} ${e.message}`);
      if (!tolerated) throw e;
      results.push({ method, path, ok: true, existed: true });
    }
  }
  return results;
}

/** Required checks: --checks overrides; otherwise the release gate's rule applied to ship-safely.json (unreadable: all four). */
export function resolveChecks({ override, projectDir = '.', load = loadConfig } = {}) {
  if (override !== undefined) return String(override).split(',').map((x) => x.trim()).filter(Boolean);
  return requiredChecksFor(load(projectDir));
}

async function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const apply = argv.includes('--apply');
  const d = await detectPlan();
  const requiredChecks = resolveChecks({ override: get('--checks'), projectDir: get('--project') ?? '.' });
  const result = planProtection({ ...d, requiredChecks });
  if (d.note) result.notes.unshift(d.note);
  console.log(`${apply ? 'Applying' : 'Dry run'}: ${d.owner}/${d.repo} (${d.visibility}, plan ${d.plan}) -> ${result.enforcement}`);
  for (const c of result.calls) console.log(`  ${c.method} ${c.path}`);
  for (const n of result.notes) console.log(`- ${n}`);
  if (apply) { await applyCalls(result.calls); console.log('Done.'); }
  else console.log('Dry run only. Re-run with --apply to make these changes.');
}

const isMain = process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
