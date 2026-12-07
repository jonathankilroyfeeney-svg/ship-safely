#!/usr/bin/env node
// Written by ship-safely. The production release gate: refuses (exit 1) unless the commit being
// released came through a merged pull request whose checks passed and that was signed off on staging.
// Usage: node release-gate.mjs --sha <commit> --mode single|batch|hotfix [--last-tag vX.Y.Z]
//    or: node release-gate.mjs --list-releases ... (the releases production can trust; see selectReleases)
//    or: node release-gate.mjs --canary-live ... (whether a later canary step may widen; see canaryWidenProblem)
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY in the environment. ship-safely.json is read at the
// released commit through the API, so the gate can run from any checkout (the workflows run it
// from the default branch, never from the commit being released).
//
// The `gh` object checkRelease uses is injected so tests need no network:
//   defaultBranch(): Promise<string>
//   pullsForCommit(sha): Promise<{ number, merged, mergedAt: string|null, state: 'open'|'closed',
//                                  labels: string[], baseRef, headRef, headSha, fromFork }[]>
//   checksPassed(sha, names, { hotfixPush }?): Promise<{ name, passed, state?: 'passed'|'failed'|'missing' }[]>
//     Check <name> is the job of .github/workflows/<name>.yml. It passes only if the newest GitHub
//     Actions check run of that name that belongs to a successful run of exactly that workflow file,
//     started by a pull_request event or by a push to a hotfix/ branch, succeeded; no run of that
//     workflow for the commit failed; and nothing (any app, or a commit status) of that name reports
//     a newer failure. A job with the same name in another workflow file never counts, and neither
//     does a hand run (workflow_dispatch). Commit statuses alone never pass a check.
//     With hotfixPush (a hotfix release), only push runs on a hotfix/ branch count: the pull
//     request runs test the hotfix merged with the default branch, so they neither pass nor fail it.
//   signoff(prNumber): Promise<{ at: string, actor: string }|null>   (latest staging-verified labeled event)
//   fullSha(sha): Promise<string>                                     (resolves an abbreviated sha)
//   stagingRun(fullSha, form): Promise<{ conclusion: string|null, status?: string, updatedAt: string }|null>
//     the run of .github/workflows/deploy-staging.yml for exactly that commit, with a trigger that
//     matches `form`, whose latest attempt started last: { event: 'push', branch } (a merge to the
//     default branch) or { event: 'workflow_dispatch', branchPrefix: 'hotfix/' } (a hand run on a
//     hotfix branch). A re-run of an older run counts from when it was re-run. status is the
//     attempt's (queued, in_progress, completed); anything but completed is refused.
//   rootTree(commit): Promise<{ truncated: boolean, tree: { path, type, sha }[] }>
//     the commit's top-level tree, not recursive (GET /git/trees/{commit}); a hotfix is refused unless
//     the `.github` entry of type tree has the same sha as at the last release (or is absent from both)
//   fileAt(ref, path): Promise<string|null>   (file text at `refs/tags/<tag>` or a commit sha, null if absent)
//   commitsBetween(fromTag|null, toSha): Promise<string[]>   (oldest first; null = everything up to toSha)
//   filesChanged(fromTag, toSha): Promise<{ files: string[], complete: boolean }>
//     paths changed between the tag and the commit (GitHub lists at most 300; complete is false then)
//   isAncestor(sha, ref): Promise<boolean>   (true when sha is in ref's history; a ref that is not a
//     full sha is a branch name)
//   headOf(ref): Promise<string>
//   tagCommit(tag): Promise<string>
//   mergeBase(a, b): Promise<string>
//
// Hotfix staging proof: the hotfix is staged by a hand run of deploy-staging.yml, so the gate reads
// that file at the released commit and refuses one whose workflow_dispatch trigger declares inputs
// (an input such as a ref would let the run deploy some other commit). See stagingWorkflowProblem.
//
// Sign-off freshness: the label must be added AFTER the newest deploy-staging.yml run for the
// released commit finished successfully (newest by its latest attempt, so a re-run counts from
// when it ran); both times are set by GitHub, not by the pusher.
//
// Not covered: who may add the staging-verified label (anyone with triage rights can). The gate
// requires it to be added AFTER the merge (hotfix: after the head commit) and prints who added it.
// Restricting it to an approver allow-list is out of scope for v1.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LABEL = 'staging-verified';
const STAGING_WORKFLOW = '.github/workflows/deploy-staging.yml';
const MAX_UNTAGGED_COMMITS = 100;
const ALL_CHECKS = ['ci', 'security', 'qa', 'stress'];

const short = (sha) => String(sha).slice(0, 7);
const sameSha = (a, b) => {
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x));
};

/** Which checks must have passed. Fails closed: unreadable or unknown requires all four; only an explicit stress.enabled false drops stress. */
export function requiredChecksFor(config) {
  const kind = config && typeof config === 'object' ? config.app?.kind : undefined;
  if (kind === 'mobile-ota' || kind === 'mobile-store') return ['ci', 'security'];
  if (kind === 'web' || kind === 'server') {
    return config.stress?.enabled === false ? ['ci', 'security', 'qa'] : [...ALL_CHECKS];
  }
  return [...ALL_CHECKS];
}

// What stagingWorkflowProblem accepts. Words: plain (no leading tag, alias or indicator character; no
// quotes, #, colon, comma or brackets) or quoted with the same safe characters (no escapes possible).
const TOP_LEVEL_KEY = /^(?:name|run-name|on|"on"|'on'|permissions|env|defaults|concurrency|jobs)[ \t]*:(?=[ \t]|$)/;
const ON_KEY = /^(?:on|"on"|'on')[ \t]*:(?=[ \t]|$)/;
const WORD = String.raw`(?:[A-Za-z0-9_./][A-Za-z0-9_./*!-]*|'[A-Za-z0-9_./*! -]*'|"[A-Za-z0-9_./*! -]*")`;
const VALUE = String.raw`(?:~|\{\}|${WORD}|\[ *(?:${WORD}(?: *, *${WORD})*)? *\])`;
const COMMENT = String.raw`(?:[ \t]+#.*)?`;
const ON_REST = new RegExp(String.raw`^(?: +${VALUE})?${COMMENT} *$`);
const SECTION_LINE = new RegExp(String.raw`^(?:[ \t]*(?:#.*)?|  *[A-Za-z_][A-Za-z0-9_-]*:(?: +${VALUE})?${COMMENT} *|  *- +${WORD}${COMMENT} *)$`);

/**
 * Why a deploy-staging.yml cannot prove that a hand run (workflow_dispatch) deployed exactly the commit
 * it ran on, or null when it can. A dispatch trigger that declares `inputs` (for example a `ref`) lets
 * the person starting the run choose what to deploy, while GitHub still records the run against the
 * branch head.
 *
 * Zero dependencies, so this does not parse YAML. It accepts only a trigger list in the plain form
 * ship-safely writes, where no reader can disagree with GitHub's YAML parser, and refuses the rest:
 *   - every top-level line is a known workflow key, so the one `on:` line found is the real trigger list;
 *   - every line of the `on:` section is blank, a comment, a `key:` whose value is empty, `~`, `{}`, a
 *     simple plain or quoted word or a one-line [list] of them, or a `- word` item. Nothing can stay open
 *     onto the next line, so the section ends at the next top-level line for YAML too;
 *   - the RAW section text, comments and quoted text included, never contains "inputs" in any case.
 */
export function stagingWorkflowProblem(text) {
  const body = String(text).replace(/^\uFEFF/, '');
  if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(body)) {
    return 'uses line breaks other than \\n and \\r\\n, so the gate cannot tell where its lines end';
  }
  const lines = body.split(/\r?\n/);
  let content = false;
  for (const line of lines) {
    if (/^(?:---|\.\.\.)(?:[ \t]|$)/.test(line)) {
      if (content) return 'holds more than one YAML document, so the gate cannot tell which trigger list GitHub uses';
    } else if (/^[^\s#%]/.test(line)) {
      content = true;
    }
  }
  const topLevel = (l) => /^[^ \t#]/.test(l) && !/^---(?:[ \t]|$)/.test(l);
  const unknown = lines.findIndex((l) => topLevel(l) && !TOP_LEVEL_KEY.test(l));
  if (unknown !== -1) {
    return `has a top-level line the gate does not recognise (line ${unknown + 1}); only name, run-name, on, permissions, env, defaults, concurrency and jobs are expected`;
  }
  const starts = lines.flatMap((l, i) => (ON_KEY.test(l) ? [i] : []));
  if (starts.length !== 1) {
    return starts.length ? 'has more than one top-level on: key' : 'has no top-level on: trigger list the gate can read';
  }
  // The on: section: its own line and every line up to the next top-level line.
  let end = starts[0] + 1;
  while (end < lines.length && !topLevel(lines[end])) end++;
  const section = lines.slice(starts[0], end);
  if (/inputs/i.test(section.join('\n'))) {
    return 'mentions inputs in its on: trigger list, comments included (its workflow_dispatch trigger must not declare inputs)';
  }
  const bad = [section[0].replace(ON_KEY, ''), ...section.slice(1)].findIndex((l, i) => !(i === 0 ? ON_REST : SECTION_LINE).test(l));
  if (bad !== -1) {
    const why = section.join('\n').includes('\\') ? 'escape sequences'
      : /(?:^|[\s[{,:])[&*][^\s[\]{},]|<</.test(section.join('\n')) ? 'YAML anchors, aliases or merge keys'
        : 'a form the gate cannot read safely';
    return `uses ${why} in its on: trigger list (line ${starts[0] + bad + 1}); ship-safely writes a plain trigger list`;
  }
  return null;
}

const unionChecks = (...lists) => ALL_CHECKS.filter((n) => lists.some((l) => l.includes(n)));

/** Read ship-safely.json from a directory. null if missing or unreadable. */
export function loadConfig(dir) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, 'ship-safely.json'), 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Decide whether a commit may go to production. Collects every reason it should not.
 * `config` is the parsed ship-safely.json (null or omitted = require all four checks).
 */
export async function checkRelease({ sha, mode, lastTag, gh, config = null }) {
  const reasons = [];
  const warnings = [];
  const signoffs = [];
  try {
    let required = ['ci', 'security'];
    if (mode !== 'hotfix') {
      // A release must not be able to relax its own rules: also honour the config as of the last release.
      required = requiredChecksFor(config);
      if (lastTag) {
        let old = {};
        try { old = JSON.parse(String(await gh.fileAt(`refs/tags/${lastTag}`, 'ship-safely.json')).replace(/^\uFEFF/, '')); } catch { /* absent or broken */ }
        if (!old || typeof old !== 'object') old = {};
        required = unionChecks(required, requiredChecksFor(old));
      }
    }
    // The staging deploy of the released commit that sign-off must follow. Null = not proven (reason given).
    let stagingAt = null;
    async function checkStaging(form) {
      const full = await gh.fullSha(sha);
      const run = await gh.stagingRun(full, form);
      // A run whose latest attempt is still going has not proven anything yet, whatever an
      // earlier attempt concluded.
      const running = run && run.status !== undefined && run.status !== 'completed';
      if (!run || running || run.conclusion !== 'success') {
        const state = running || run?.conclusion == null ? 'has not finished' : run.conclusion;
        reasons.push(`Commit ${short(sha)} was never deployed to staging successfully${run ? ` (the latest staging deploy ${state})` : ''}.`);
      } else {
        stagingAt = run.updatedAt;
      }
    }
    const verified = new Set();
    const pullCache = new Map();
    const pulls = (c) => {
      if (!pullCache.has(c)) pullCache.set(c, gh.pullsForCommit(c));
      return pullCache.get(c);
    };

    // Sign-off, label and checks for one PR. Checks are read on the PR's own final head, not the merge commit.
    async function verifyPr(p, stagingAt, checkOpts) {
      if (verified.has(p.number)) return;
      verified.add(p.number);
      if (!p.labels.includes(LABEL)) {
        reasons.push(`PR #${p.number} was not signed off on staging: it needs the "${LABEL}" label.`);
      } else {
        const s = await gh.signoff(p.number);
        if (!s) {
          reasons.push(`PR #${p.number} has the "${LABEL}" label but GitHub has no record of who added it; remove it and add it again after checking staging.`);
        } else if (stagingAt && !(Date.parse(s.at) > Date.parse(stagingAt))) {
          reasons.push(`The "${LABEL}" label on PR #${p.number} was added before the latest staging deploy of ${short(sha)} finished, so it cannot prove that deploy was checked; remove it and add it again after checking staging.`);
        } else {
          signoffs.push({ pr: p.number, actor: s.actor });
        }
      }
      const results = checkOpts ? await gh.checksPassed(p.headSha, required, checkOpts) : await gh.checksPassed(p.headSha, required);
      for (const name of required) {
        const r = results.find((x) => x.name === name);
        if (r?.passed) continue;
        if (!r || r.state === 'missing') reasons.push(`required check ${name} did not run on PR #${p.number} (commit ${short(p.headSha)}).`);
        else reasons.push(`required check ${name} did not pass on PR #${p.number} (commit ${short(p.headSha)}).`);
      }
    }

    async function mustBeHeadOf(branch) {
      const head = await gh.headOf(branch);
      if (!sameSha(head, sha)) {
        reasons.push(`${branch} has unverified commits after this one: ${branch} is at ${short(head)} but you are releasing ${short(sha)}.`);
      }
    }

    if (mode === 'hotfix') {
      if (!lastTag) {
        reasons.push('There is no earlier release to branch a hotfix from, so hotfix mode cannot be used. Release the fix as a normal change instead.');
      } else {
        const branch = await gh.defaultBranch();
        const hotfix = (await pulls(sha)).find((p) => p.state === 'open' && !p.merged && /^hotfix\//.test(p.headRef) && !p.fromFork && sameSha(p.headSha, sha));
        if (!hotfix) {
          reasons.push(`Commit ${short(sha)} is not the latest commit of an open pull request from a hotfix/ branch in this repository.`);
        } else {
          if (hotfix.baseRef !== branch) {
            reasons.push(`The hotfix PR #${hotfix.number} targets ${hotfix.baseRef}, not ${branch}.`);
          }
          await checkStaging({ event: 'workflow_dispatch', branchPrefix: 'hotfix/' });
          // The released commit is the hotfix head itself. Its pull request runs test it merged
          // with the default branch (and whatever waits there), so only its push runs count.
          await verifyPr(hotfix, stagingAt, { hotfixPush: true });
        }
        const full = await gh.fullSha(sha);
        const tagSha = await gh.tagCommit(lastTag);
        const base = await gh.mergeBase(sha, tagSha);
        if (!sameSha(base, tagSha)) {
          reasons.push(`Commit ${short(sha)} is not based on the last release ${lastTag}: a hotfix must branch from the last release tag.`);
        } else {
          // The hotfix branch could otherwise alter its own staging or release workflow. Compare the
          // .github tree object itself (one root-tree read per side), not a changed-files list, which
          // GitHub cuts off at 300 files.
          const [before, after] = await Promise.all([gh.rootTree(tagSha), gh.rootTree(full)]);
          if (before.truncated || after.truncated) {
            reasons.push(`GitHub returned only part of the top-level file list, so the gate cannot tell whether this hotfix changes .github/; ship it as a normal change.`);
          } else {
            const githubDir = (t) => t.tree.find((e) => e.path === '.github' && e.type === 'tree')?.sha ?? null;
            if (githubDir(before) !== githubDir(after)) {
              reasons.push(`This hotfix changes .github/ (workflows or ship-safely scripts) since ${lastTag}; ship that as a normal change.`);
            }
          }
        }
        // A staging workflow whose hand runs take inputs could have deployed some other commit.
        const workflow = await gh.fileAt(full, STAGING_WORKFLOW);
        const problem = workflow == null ? null : stagingWorkflowProblem(workflow);
        if (workflow == null || problem) {
          reasons.push(`${workflow == null ? `${STAGING_WORKFLOW} is missing at ${short(sha)}` : `${STAGING_WORKFLOW} at ${short(sha)} ${problem}`}. ` +
            'The hotfix is staged by a hand run (workflow_dispatch) of that workflow, and a hand run that takes inputs (such as a ref) can deploy a commit other than the one it ran on, so the staging deploy would prove nothing about this commit. ' +
            `Ship ship-safely's current deploy-staging.yml (no inputs; it deploys the commit it runs on) as a normal release, then branch the hotfix from that release.`);
        }
      }
    } else if (mode === 'single' || mode === 'batch') {
      const branch = await gh.defaultBranch();
      if (!(await gh.isAncestor(sha, branch))) {
        reasons.push(`Commit ${short(sha)} is not on ${branch}.`);
      }
      if (lastTag) {
        // The live release must be in this commit's history. A hotfix released from its own branch
        // and not merged back yet is not, and releasing past it would silently undo the fix.
        if (!(await gh.isAncestor(await gh.tagCommit(lastTag), sha))) {
          reasons.push(`The live release ${lastTag} is not in this commit's history; merge the hotfix branch back into ${branch} with a merge commit (not a squash merge, which leaves the released commit out of the history) first, then release from there. If it was squash-merged already, open a pull request from a branch made from ${lastTag} and merge that with a merge commit.`);
        }
        // A changed workflow can change what the checks above prove. Only a person reading the
        // change can catch that, so say so loudly (a warning, not a refusal).
        const { files, complete } = await gh.filesChanged(lastTag, sha);
        const workflows = files.filter((f) => f.startsWith('.github/workflows/'));
        if (workflows.length) {
          warnings.push(`This release changes workflow files since ${lastTag}: ${workflows.join(', ')}. A changed workflow can change what the checks prove; make sure a person read these changes before releasing.`);
        }
        if (!complete) {
          warnings.push(`GitHub listed only the first ${files.length} changed files since ${lastTag}, so workflow changes may be missing from this warning.`);
        }
      }
      if (mode === 'batch' && config?.release?.batching !== true) {
        warnings.push('Batch mode is being used although release.batching is not true in ship-safely.json. Batch is meant for that setting, or for one release after a revert, a rollback or a hotfix merge-back.');
      }
      const mergedInto = async (c) => (await pulls(c)).filter((p) => p.merged && p.baseRef === branch);
      const commits = await gh.commitsBetween(lastTag ?? null, sha);
      const tooMany = !lastTag && commits.length > MAX_UNTAGGED_COMMITS;
      if (tooMany) {
        reasons.push(`There is no trusted release yet and ${branch} has more than ${MAX_UNTAGGED_COMMITS} commits, too many to check one by one: make the one-time baseline release first. `
          + `It records the commit production already runs as the first release and deploys nothing. Confirm production already runs the head of ${branch}, then a repository admin starts it: `
          + `gh workflow run deploy-production.yml --ref ${branch} -f mode=baseline -f rollout=full`);
      }

      if (mode === 'single') {
        const prs = await mergedInto(sha);
        if (prs.length === 0) {
          reasons.push(`Commit ${short(sha)} has no merged pull request into ${branch}. Was it pushed directly?`);
        } else if (prs.length > 1) {
          reasons.push(`Commit ${short(sha)} belongs to more than one merged pull request (${prs.map((p) => `#${p.number}`).join(', ')}), so it is unclear which was signed off.`);
        } else {
          const p = prs[0];
          await checkStaging({ event: 'push', branch });
          await verifyPr(p, stagingAt);
          // One change per release: nothing else may ride along between the last release and this commit.
          if (!tooMany) {
            for (const c of commits) {
              const owners = await mergedInto(c);
              if (owners.some((q) => q.number === p.number)) continue;
              const what = owners.length ? `PR ${owners.map((q) => `#${q.number}`).join(', ')}, commit ${short(c)}` : `commit ${short(c)} has no pull request`;
              const batchHint = config?.release?.batching === true
                ? 'or use batch mode'
                : 'batch mode is only for release.batching true in ship-safely.json, or for one release after a revert, a rollback or a hotfix merge-back';
              reasons.push(lastTag
                ? `This release contains other changes (${what}); release them one at a time (${batchHint}).`
                : `There is no earlier release and this history contains other changes (${what}): make the baseline release first with deploy-production.yml in baseline mode, as the setup guide says (${batchHint}).`);
              break;
            }
          }
        }
      } else if (!tooMany) {
        if (commits.length === 0) {
          reasons.push(`There is nothing new to release: no commits between ${lastTag ?? 'the start of history'} and ${short(sha)}.`);
        } else {
          await checkStaging({ event: 'push', branch });
          for (const c of commits) {
            const prs = await mergedInto(c);
            if (prs.length === 0) reasons.push(`Commit ${short(c)} has no merged pull request into ${branch}. Was it pushed directly?`);
            for (const p of prs) await verifyPr(p, stagingAt);
          }
        }
      }
      await mustBeHeadOf(branch);
    } else {
      reasons.push(`Unknown mode "${mode}": use single, batch or hotfix.`);
    }
  } catch (e) {
    reasons.push(`Could not check GitHub, so the release is refused: ${e?.message ?? e}`);
  }
  return { ok: reasons.length === 0, reasons, warnings, signoffs };
}

// ---- the real GitHub client ----

/** gh built on fetch. `fetchImpl` and `apiUrl` are injectable for tests. */
export function createGhClient({ token, repo, fetchImpl = fetch, apiUrl = 'https://api.github.com' }) {
  const base = apiUrl.replace(/\/+$/, '');
  const origin = new URL(base).origin;
  const repoPath = `/repos/${repo}`;
  const refPath = (ref) => ref.split('/').map(encodeURIComponent).join('/');
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'ship-safely-release-gate',
  };

  async function get(url) {
    let res;
    try {
      res = await fetchImpl(url, { method: 'GET', headers });
    } catch (e) {
      throw new Error(`could not reach GitHub (${e?.message ?? e})`);
    }
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json())?.message ?? ''; } catch { /* no body */ }
      const err = new Error(`GitHub answered ${res.status} for GET ${new URL(url).pathname}${detail ? `: ${detail}` : ''}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  /** GET a path, following Link rel="next". Arrays are concatenated; objects contribute their `key` array. */
  async function paged(pathAndQuery, { key, stopAfter = Infinity } = {}) {
    let url = `${base}${pathAndQuery}`;
    const items = [];
    while (url) {
      const res = await get(url);
      const body = await res.json();
      items.push(...(key ? body[key] ?? [] : body));
      if (items.length > stopAfter) break;
      const m = /<([^>]+)>\s*;\s*rel="next"/.exec(res.headers.get('link') ?? '');
      url = m ? m[1] : null;
      if (url && new URL(url).origin !== origin) throw new Error('GitHub sent a next-page link pointing at another host; refusing to follow it');
    }
    return items;
  }

  const one = async (pathAndQuery) => (await get(`${base}${pathAndQuery}`)).json();

  const gh = {
    /** Every Release: its tag, whether it is a draft, and its body. */
    async releases() {
      return (await paged(`${repoPath}/releases?per_page=100`)).map((r) => ({ tag: r.tag_name, draft: r.draft === true, body: r.body ?? '' }));
    },
    // A run's first attempt, never its latest. Anyone with write access can re-run a finished run
    // (for 30 days), and every deploy-production job refuses a re-run in its first step, so the
    // latest attempt of a run that published a release can be a failure. Reading it would drop a
    // live release from the list, and an empty-tag rollback would then aim one release too far.
    async run(id) {
      const r = await one(`${repoPath}/actions/runs/${encodeURIComponent(id)}/attempts/1`);
      return { path: r.path, head_branch: r.head_branch, head_sha: r.head_sha, event: r.event, status: r.status, conclusion: r.conclusion, display_title: r.display_title };
    },
    /** The newest 50 hand-started runs of one workflow file on one branch, newest first. */
    async workflowRuns(file, branch) {
      const body = await one(`${repoPath}/actions/workflows/${encodeURIComponent(file)}/runs?branch=${encodeURIComponent(branch)}&event=workflow_dispatch&per_page=50`);
      return (body.workflow_runs ?? []).map((r) => ({
        id: String(r.id), status: r.status, conclusion: r.conclusion, run_attempt: r.run_attempt,
        created_at: r.created_at, updated_at: r.updated_at, display_title: r.display_title,
      }));
    },
    async runJobs(id) {
      return (await paged(`${repoPath}/actions/runs/${encodeURIComponent(id)}/attempts/1/jobs?per_page=100`, { key: 'jobs' })).map((j) => ({ name: j.name, conclusion: j.conclusion }));
    },
    async defaultBranch() {
      return (await one(repoPath)).default_branch;
    },
    async headOf(ref) {
      return (await one(`${repoPath}/git/ref/heads/${refPath(ref)}`)).object.sha;
    },
    async tagCommit(tag) {
      let obj = (await one(`${repoPath}/git/ref/tags/${refPath(tag)}`)).object;
      for (let i = 0; obj.type === 'tag' && i < 5; i++) obj = (await one(`${repoPath}/git/tags/${obj.sha}`)).object; // annotated tag
      if (obj.type !== 'commit') throw new Error(`tag ${tag} does not point at a commit`);
      return obj.sha;
    },
    async fullSha(sha) {
      return (await one(`${repoPath}/commits/${sha}`)).sha;
    },
    async rootTree(commit) {
      // Non-recursive on purpose: only the top-level entries are needed, and their count is small.
      const body = await one(`${repoPath}/git/trees/${commit}`);
      return {
        truncated: body.truncated === true,
        tree: (body.tree ?? []).map((e) => ({ path: e.path, type: e.type, sha: e.sha })),
      };
    },
    async stagingRun(fullSha, form) {
      const all = await paged(`${repoPath}/actions/workflows/deploy-staging.yml/runs?head_sha=${fullSha}&per_page=100`, { key: 'workflow_runs' });
      // Only the real workflow file, started the way this release mode expects (the run's path may carry an @ref suffix).
      const runs = all.filter((r) =>
        String(r.path ?? '').replace(/@.*$/, '') === '.github/workflows/deploy-staging.yml' &&
        r.event === form.event &&
        sameSha(r.head_sha ?? '', fullSha) &&
        (form.branch !== undefined ? r.head_branch === form.branch : String(r.head_branch ?? '').startsWith(form.branchPrefix)));
      // What staging runs now is the attempt that started last. A run's created_at never changes,
      // so a re-run of an older run (which can finish after a newer run) would be missed by it;
      // run_started_at is when the run's latest attempt started, so it moves with a re-run.
      // created_at stands in when an answer has no run_started_at. Ties go to the higher id.
      const at = (r) => Date.parse(r.run_started_at ?? r.created_at ?? '') || 0;
      const newest = runs.reduce((m, r) => (!m || at(r) > at(m) || (at(r) === at(m) && r.id > m.id) ? r : m), null);
      // updated_at is when that attempt last changed (its finish, once completed): the sign-off
      // must come after it.
      return newest ? { conclusion: newest.conclusion ?? null, status: newest.status ?? 'completed', updatedAt: newest.updated_at } : null;
    },
    async fileAt(ref, filePath) {
      try {
        const r = await one(`${repoPath}/contents/${refPath(filePath)}?ref=${encodeURIComponent(ref)}`);
        return Buffer.from(r.content ?? '', 'base64').toString('utf8');
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },
    async signoff(prNumber) {
      const events = await paged(`${repoPath}/issues/${prNumber}/events?per_page=100`);
      const last = events.filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label?.name === LABEL).pop();
      return last?.event === 'labeled' ? { at: last.created_at, actor: last.actor?.login ?? 'unknown' } : null;
    },
    async isAncestor(sha, ref) {
      // A branch name is resolved as a branch first: a tag with the same name (a tag called main)
      // would otherwise win in the comparison.
      const to = /^[0-9a-f]{40}$/.test(ref) ? ref : await gh.headOf(ref);
      const { status } = await one(`${repoPath}/compare/${sha}...${to}?per_page=1`);
      return status === 'ahead' || status === 'identical';
    },
    async mergeBase(a, b) {
      return (await one(`${repoPath}/compare/${a}...${b}?per_page=1`)).merge_base_commit.sha;
    },
    async commitsBetween(fromTag, toSha) {
      if (!fromTag) {
        const commits = await paged(`${repoPath}/commits?sha=${toSha}&per_page=100`, { stopAfter: MAX_UNTAGGED_COMMITS });
        return commits.map((c) => c.sha);
      }
      const tagSha = await gh.tagCommit(fromTag);
      const commits = await paged(`${repoPath}/compare/${tagSha}...${toSha}?per_page=100`, { key: 'commits' });
      return commits.map((c) => c.sha);
    },
    async pullsForCommit(sha) {
      const pulls = await paged(`${repoPath}/commits/${sha}/pulls?per_page=100`);
      return pulls.map((p) => ({
        number: p.number,
        merged: Boolean(p.merged_at),
        mergedAt: p.merged_at ?? null,
        state: p.state === 'open' ? 'open' : 'closed',
        labels: (p.labels ?? []).map((l) => l.name),
        baseRef: p.base?.ref,
        headRef: p.head?.ref ?? '',
        headSha: p.head?.sha ?? '',
        fromFork: !p.head?.repo || p.head.repo.full_name !== p.base?.repo?.full_name,
      }));
    },
    async filesChanged(fromTag, toSha) {
      const tagSha = await gh.tagCommit(fromTag);
      // The changed-files list only comes with the first page, and GitHub stops it at 300 files.
      const body = await one(`${repoPath}/compare/${tagSha}...${toSha}?per_page=1`);
      const files = (body.files ?? []).map((f) => f.filename);
      return { files, complete: files.length < 300 };
    },
    async checksPassed(sha, names, { hotfixPush = false } = {}) {
      const runs = await paged(`${repoPath}/commits/${sha}/check-runs?per_page=100`, { key: 'check_runs' });
      const statuses = await paged(`${repoPath}/commits/${sha}/statuses?per_page=100`);
      const workflowRuns = (await paged(`${repoPath}/actions/runs?head_sha=${sha}&per_page=100`, { key: 'workflow_runs' }))
        .filter((r) => sameSha(r.head_sha ?? '', sha));
      // Unknown time is NaN; for a failure, ties and unknown times count as newer (fail closed).
      const time = (x) => Date.parse(x.completed_at ?? x.started_at ?? x.created_at ?? x.updated_at ?? '');
      const atOrAfter = (x, t) => !Number.isFinite(time(x)) || time(x) >= t;
      const bad = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
      // A workflow run's conclusion is its latest attempt, so a re-run that passed clears a failure.
      const failedRun = new Set(['failure', 'timed_out', 'startup_failure']);
      // For a hotfix, a pull request run tests the hotfix merged with the default branch, not the
      // commit being released: its results neither pass nor fail the check.
      const fromHotfixPush = (r) => r.event === 'push' && String(r.head_branch ?? '').startsWith('hotfix/');
      const prSuites = new Set(workflowRuns.filter((r) => r.event === 'pull_request').map((r) => r.check_suite_id));
      const considered = hotfixPush ? runs.filter((r) => !prSuites.has(r.check_suite?.id)) : runs;
      return names.map((name) => {
        // Provenance: the check must come from the real workflow file, started by a pull request or
        // by a push to a hotfix/ branch. A job named like the check in another file never counts.
        const ofWorkflow = workflowRuns.filter((r) => String(r.path ?? '').replace(/@.*$/, '') === `.github/workflows/${name}.yml` && (!hotfixPush || fromHotfixPush(r)));
        if (ofWorkflow.some((r) => failedRun.has(r.conclusion))) return { name, passed: false, state: 'failed' };
        const trusted = new Set(ofWorkflow
          .filter((r) => r.conclusion === 'success' && (r.event === 'pull_request' || fromHotfixPush(r)))
          .map((r) => r.check_suite_id));
        const mine = considered.filter((r) => r.name === name && r.app?.slug === 'github-actions' && r.check_suite?.id != null && trusted.has(r.check_suite.id));
        const ts = (x) => (Number.isFinite(time(x)) ? time(x) : 0);
        const newest = mine.reduce((m, r) => (!m || ts(r) > ts(m) || (ts(r) === ts(m) && r.id > m.id) ? r : m), null);
        if (!newest) return { name, passed: false, state: 'missing' };
        const t = ts(newest);
        const newerFailure =
          considered.some((r) => r.name === name && r !== newest && atOrAfter(r, t) && bad.has(r.conclusion)) ||
          statuses.some((s) => s.context === name && atOrAfter(s, t) && (s.state === 'failure' || s.state === 'error'));
        const passed = newest.conclusion === 'success' && !newerFailure;
        return { name, passed, state: passed ? 'passed' : 'failed' };
      });
    },
  };
  return gh;
}

// ---- which tags are releases ----

const RELEASE_TAG = {
  semver: /^v(\d+)\.(\d+)\.(\d+)$/,
  date: /^v(\d{4})\.(\d{2})\.(\d{2})(?:-(\d+))?$/,
};
const PRODUCTION_WORKFLOW = '.github/workflows/deploy-production.yml';
/** The line deploy-production's release job writes into every Release it publishes. */
export const RUN_LINE = /^ship-safely-run: (\d{1,20})[ \t]*\r?$/m;

/** Orders two release tags of one style, oldest first (a date tag without -N sorts before -2). */
export function compareReleaseTags(a, b, tagStyle = 'semver') {
  const re = RELEASE_TAG[tagStyle] ?? RELEASE_TAG.semver;
  const x = a.match(re).slice(1).map((n) => Number(n ?? 0));
  const y = b.match(re).slice(1).map((n) => Number(n ?? 0));
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * The releases production can trust, oldest first, and every release-shaped tag left out (with why).
 * Any workflow run can create a tag and a GitHub Release (the GitHub Actions token is allowed past
 * the tag ruleset), a tag can be deleted and made again on any commit, and a Release follows the
 * tag's name, so neither the tag, nor its place in a branch, nor who made or edited the Release
 * proves anything. A release-shaped tag with a published (non-draft) Release and no
 * rolled-back/<tag> marker is trusted only when its Release names a run (a
 * `ship-safely-run: <id>` line) of .github/workflows/deploy-production.yml that:
 *   - was started by hand (workflow_dispatch) on the default branch and succeeded;
 *   - ran a commit in the default branch's history, so it ran that commit's reviewed workflow file
 *     (with the release gate and the default-branch guard), not a copy from a tag named like the
 *     branch;
 *   - has the title that workflow gives a run releasing exactly this tag's commit (so a tag moved
 *     to another commit no longer matches); and
 *   - has a release job named `release <tag> <commit>` that succeeded for exactly this tag and
 *     commit. A forger can cite a real run, but not one that released this tag on this commit.
 * The baseline release made at setup comes from such a run too (deploy-production's baseline mode).
 * `src` is injected: tags [{ name, sha }] (every tag, markers included); releases [{ tag, draft,
 * body }]; run(id) -> { path, head_branch, head_sha, event, conclusion, display_title } | null;
 * jobs(id) -> [{ name, conclusion }]; onDefaultBranch(sha) -> true when sha is in the default
 * branch's history. run and jobs describe the run's first attempt: the one that published (a
 * re-run is refused, so a later attempt never publishes and must not undo the first).
 * Only an answer that proves a tag is not a release skips it: a run that is not the real thing,
 * or one GitHub says is gone (404 or 410). Any other failed lookup (a 5xx, a rate limit, no
 * network) throws, so the caller fails rather than trusting a shorter list: a release dropped by
 * a passing outage would make the next rollback aim one release too far back.
 */
export async function selectReleases(src, { tagStyle = 'semver', defaultBranch } = {}) {
  const re = RELEASE_TAG[tagStyle] ?? RELEASE_TAG.semver;
  const marked = new Set(src.tags.filter((t) => t.name.startsWith('rolled-back/')).map((t) => t.name.slice('rolled-back/'.length)));
  const published = new Map(src.releases.filter((r) => r && r.draft !== true).map((r) => [r.tag, r]));
  const shaped = src.tags.filter((t) => re.test(t.name)).sort((a, b) => compareReleaseTags(a.name, b.name, tagStyle));
  const releases = [];
  const skipped = [];
  for (const t of shaped) {
    const rel = published.get(t.name);
    if (marked.has(t.name)) { skipped.push({ tag: t.name, why: 'it was rolled back (it has a rolled-back/ marker)' }); continue; }
    if (!rel) { skipped.push({ tag: t.name, why: 'it has no published GitHub Release' }); continue; }
    const fromRun = await workflowEvidence(src, t, rel, defaultBranch);
    if (fromRun.ok) releases.push({ tag: t.name, sha: t.sha });
    else skipped.push({ tag: t.name, why: fromRun.why });
  }
  return { releases, skipped };
}

/** GitHub's answer for something that does not exist, or no longer does. */
const gone = (e) => e?.status === 404 || e?.status === 410;

async function workflowEvidence(src, tag, rel, defaultBranch) {
  const m = RUN_LINE.exec(String(rel.body ?? ''));
  if (!m) return { ok: false, why: 'its Release names no ship-safely run' };
  const id = m[1];
  // A lookup that failed for any other reason than "gone" proves nothing either way.
  const ask = async (what, fn, ifGone) => {
    try {
      return await fn();
    } catch (e) {
      if (gone(e)) return ifGone;
      throw new Error(`could not check whether ${tag.name} is a release: reading ${what} failed (${e?.message ?? e})`);
    }
  };
  const run = await ask(`the run ${id}`, () => src.run(id), null);
  if (!run) return { ok: false, why: `the run ${id} its Release names does not exist (it may have been deleted)` };
  const fail = (what) => ({ ok: false, why: `the run ${id} its Release names ${what}` });
  if (String(run.path ?? '').replace(/@.*$/, '') !== PRODUCTION_WORKFLOW) return fail(`is not a run of ${PRODUCTION_WORKFLOW}`);
  if (run.head_branch !== defaultBranch) return fail(`did not run on ${defaultBranch}`);
  if (run.event !== 'workflow_dispatch') return fail('was not started by hand (workflow_dispatch)');
  if (run.conclusion !== 'success') return fail('did not succeed');
  const titles = [tag.name, tag.name.replace(/^v/, ''), 'auto'].map((v) => `deploy-production ${v} ${tag.sha}`);
  if (!titles.includes(run.display_title)) return fail(`released something else (${run.display_title})`);
  const jobs = (await ask(`the jobs of the run ${id}`, () => src.jobs(id), [])) ?? [];
  if (!jobs.some((j) => j.name === `release ${tag.name} ${tag.sha}` && j.conclusion === 'success')) return fail(`did not publish ${tag.name} for ${tag.sha}`);
  // Last, as it costs a request: a run from a tag named like the default branch reports that
  // branch as head_branch, but the commit it ran is not in the branch's history.
  const onBranch = /^[0-9a-f]{40}$/.test(String(run.head_sha ?? '')) &&
    (await ask(`whether ${run.head_sha} is in the history of ${defaultBranch}`, () => src.onDefaultBranch(run.head_sha), false)) === true;
  if (!onBranch) return fail(`ran commit ${run.head_sha || '(unknown)'}, which is not in the history of ${defaultBranch}`);
  return { ok: true };
}

// ---- widening a canary ----

/**
 * Only the first canary step deploys; later steps widen what it shipped, and the step that reaches
 * 100% tags the run's commit as the release. So a later step may go on only while production
 * still runs that commit: the newest production run that succeeded (by its first attempt) released
 * exactly `sha`, no newer production run that failed got as far as its deploy job (whose failure
 * steps roll production back by themselves), and no rollback run has run since. Otherwise a merge
 * to the default branch between steps would tag a commit production never ran, and a later
 * rollback to that tag would ship it without a canary. Returns null when the step may widen, else
 * the reason.
 * `src`: productionRuns() and rollbackRuns() -> runs newest first ({ id, status, conclusion,
 * run_attempt, created_at, updated_at, display_title }); run(id) -> the run's first attempt
 * ({ status, conclusion, ... }) or null; jobs(id) -> its first attempt's jobs [{ name, conclusion }].
 * Only the newest 50 runs are read: a longer streak of failures refuses, which is the safe side.
 */
export async function canaryWidenProblem(src, { sha, currentRunId }) {
  let live = null;
  for (const r of await src.productionRuns()) {
    if (String(r.id) === String(currentRunId)) continue;
    // A re-run is refused in its first step, so only the first attempt says what shipped.
    const first = Number(r.run_attempt) > 1 ? await src.run(r.id) : r;
    if (!first) return `could not read the first attempt of production run ${r.id}, so nothing shows which commit production runs`;
    // Still waiting for the production group: it has changed nothing yet.
    if (first.status !== 'completed') continue;
    if (first.conclusion === 'success') { live = r; break; }
    // Failed or cancelled: harmless only if its deploy job never started (the gate refused it, or
    // it was cancelled while waiting); a deploy job that ran may have rolled production back.
    const deployed = (await src.jobs(r.id)).some((j) => j.name === 'deploy' && j.conclusion !== 'skipped');
    if (deployed) return `production run ${r.id} ran its deploy job and did not succeed (${first.conclusion}), so production may no longer run ${sha}`;
  }
  if (!live) return 'no earlier production run succeeded, so nothing shows which commit production runs';
  // The run title is `deploy-production <version|auto> <released commit>` (deploy-production.yml run-name).
  const shipped = String(live.display_title ?? '').trim().split(/\s+/).pop();
  if (shipped !== sha) {
    return `the last production run that succeeded (${live.id}) released ${shipped || 'an unknown commit'}, not ${sha}: the default branch moved since the canary started, or the canary's first step never succeeded`;
  }
  const started = Date.parse(live.created_at);
  // Whatever its result: a failed or cancelled rollback may have changed production too. A run
  // with no readable time counts as after it.
  const after = (await src.rollbackRuns()).find((r) => !(Date.parse(r.updated_at ?? r.created_at) < started));
  if (after) return `a rollback run (${after.id}) ran after it, so production may no longer run ${sha}`;
  return null;
}

async function canaryLiveCli(argv, { log, client, runId }) {
  const opts = {};
  const flags = { '--sha': 'sha', '--default-branch': 'defaultBranch' };
  for (let i = 0; i < argv.length; i++) {
    if (!Object.hasOwn(flags, argv[i])) throw new Error(`unknown argument ${argv[i]}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${argv[i - 1]} needs a value`);
    opts[flags[argv[i - 1]]] = v;
  }
  if (!/^[0-9a-f]{40}$/.test(opts.sha ?? '')) throw new Error('--sha must be a full 40-character commit SHA');
  if (!opts.defaultBranch) throw new Error('--canary-live needs --default-branch');
  const why = await canaryWidenProblem({
    productionRuns: () => client.workflowRuns('deploy-production.yml', opts.defaultBranch),
    rollbackRuns: () => client.workflowRuns('rollback.yml', opts.defaultBranch),
    run: (id) => client.run(id),
    jobs: (id) => client.runJobs(id),
  }, { sha: opts.sha, currentRunId: runId });
  if (why) {
    log(`Refused: ${why}.`);
    return 1;
  }
  log(`Production still runs ${opts.sha}, the commit this canary started with.`);
  return 0;
}

/** Lists the releases for the workflows: tags from the local clone (git), the rest from the API. */
async function listReleasesCli(argv, { log, err, git, client }) {
  const opts = {};
  const flags = { '--tag-style': 'tagStyle', '--default-branch': 'defaultBranch' };
  for (let i = 0; i < argv.length; i++) {
    if (!Object.hasOwn(flags, argv[i])) throw new Error(`unknown argument ${argv[i]}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${argv[i - 1]} needs a value`);
    opts[flags[argv[i - 1]]] = v;
  }
  for (const k of Object.values(flags)) if (!opts[k]) throw new Error(`--list-releases needs ${Object.keys(flags).join(' and ')}`);
  if (!Object.hasOwn(RELEASE_TAG, opts.tagStyle)) throw new Error('--tag-style must be semver or date');
  const tags = git(['for-each-ref', '--format=%(refname:strip=2) %(objectname) %(*objectname)', 'refs/tags'])
    .split(/\r?\n/).filter(Boolean).map((l) => {
      const [name, obj, peeled] = l.split(' ');
      return { name, sha: peeled || obj };
    });
  let head = null;
  const { releases, skipped } = await selectReleases({
    tags,
    releases: await client.releases(),
    run: (id) => client.run(id),
    jobs: (id) => client.runJobs(id),
    // Against the branch's head commit, resolved once as a branch (never a tag of the same name).
    onDefaultBranch: async (sha) => {
      if (!head) {
        try {
          head = await client.headOf(opts.defaultBranch);
        } catch (e) {
          // Never a 404 to the caller: a missing branch must stop the list, not empty it.
          throw new Error(`could not find the head of ${opts.defaultBranch} (${e?.message ?? e})`);
        }
      }
      return client.isAncestor(sha, head);
    },
  }, opts);
  for (const s of skipped) err(`Not counted as a release: ${s.tag}, because ${s.why}.`);
  for (const r of releases) log(`${r.tag} ${r.sha}`);
  return 0;
}

// ---- command line ----

const USAGE = 'usage: release-gate.mjs --sha <commit> --mode single|batch|hotfix [--last-tag vX.Y.Z]';
const CANARY_USAGE = 'usage: release-gate.mjs --canary-live --sha <commit> --default-branch <name>   (needs GITHUB_TOKEN and GITHUB_REPOSITORY)';
const LIST_USAGE ='usage: release-gate.mjs --list-releases --tag-style semver|date --default-branch <name>   (needs GITHUB_TOKEN and GITHUB_REPOSITORY)';

function parseArgs(argv) {
  const opts = {};
  const flags = { '--sha': 'sha', '--mode': 'mode', '--last-tag': 'lastTag' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!Object.hasOwn(flags, a)) throw new Error(`unknown argument ${a}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    opts[flags[a]] = v;
  }
  if (!opts.sha || !/^[0-9a-f]{7,40}$/i.test(opts.sha)) throw new Error('--sha must be a commit hash (7 to 40 hex characters)');
  if (!['single', 'batch', 'hotfix'].includes(opts.mode)) throw new Error('--mode must be single, batch or hotfix');
  if (opts.lastTag !== undefined && !/^v[0-9][0-9A-Za-z.-]*$/.test(opts.lastTag)) throw new Error('--last-tag must look like v1.2.3');
  return opts;
}

/** ship-safely.json at a commit, read through the API. null if absent or unreadable (all four checks then). */
export async function configAt(gh, ref) {
  try {
    const parsed = JSON.parse(String(await gh.fileAt(ref, 'ship-safely.json')).replace(/^﻿/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Returns the exit code. `gh`, `fetchImpl`, `env`, `log` and `err` are injectable for tests. */
export async function main(argv, {
  env = process.env, gh, fetchImpl,
  log = console.log, err = console.error,
  git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
} = {}) {
  if (argv[0] === '--canary-live') {
    try {
      const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
      if (!gh && (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo))) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY (owner/name) must be set.');
      const client = gh ?? createGhClient({ token, repo, fetchImpl, apiUrl: env.GITHUB_API_URL || undefined });
      return await canaryLiveCli(argv.slice(1), { log, client, runId: env.GITHUB_RUN_ID });
    } catch (e) {
      err(`release-gate: ${e.message}\n${CANARY_USAGE}`);
      return 2;
    }
  }
  if (argv[0] === '--list-releases') {
    try {
      const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
      if (!gh && (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo))) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY (owner/name) must be set.');
      const client = gh ?? createGhClient({ token, repo, fetchImpl, apiUrl: env.GITHUB_API_URL || undefined });
      return await listReleasesCli(argv.slice(1), { log, err, git, client });
    } catch (e) {
      err(`release-gate: ${e.message}\n${LIST_USAGE}`);
      return 2;
    }
  }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`release-gate: ${e.message}\n${USAGE}`);
    return 2;
  }
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
  if (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    err('release-gate: GITHUB_TOKEN and GITHUB_REPOSITORY (owner/name) must be set.');
    return 2;
  }
  const client = gh ?? createGhClient({ token, repo, fetchImpl, apiUrl: env.GITHUB_API_URL || undefined });
  // The config of the commit being released, never of whatever checkout the gate runs from.
  const config = await configAt(client, opts.sha);
  const { ok, reasons, warnings, signoffs } = await checkRelease({ ...opts, gh: client, config });
  for (const w of warnings) log(`::warning::${w}`);
  if (ok) {
    log(`Release gate passed for ${opts.sha}`);
    for (const x of signoffs) log(`  PR #${x.pr} signed off by @${x.actor}`);
    return 0;
  }
  err(`Release gate REFUSED for ${opts.sha}. Nothing was deployed. Reasons:`);
  for (const r of reasons) err(`  - ${r}`);
  return 1;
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

if (isMain()) process.exitCode = await main(process.argv.slice(2));
