# Releasing {{app.name}}

This repository ships changes with ship-safely. Every change takes the same path, so you always
know what is live, a problem can be traced to one change, and a bad release can be undone in
minutes. Claude (with the ship-safely skill) runs these steps for you and asks before anything
reaches your users. This page is for when you want to see how it works or do a step yourself.

The settings live in `ship-safely.json`. The workflows in `.github/workflows/` and the scripts in
`.github/ship-safely/` are generated from it: change the settings and generate them again rather
than editing the workflows by hand.

## The path of a change

1. **Branch.** One change (a fix, a feature, an upgrade) per branch, made from an up-to-date `main`.
2. **Pull request.** The checks run on it. It merges only when they pass.
3. **Merge.** The merge deploys the change to staging automatically.
4. **Check staging** and sign off with the `staging-verified` label on the pull request.
5. **Production**, started by hand: everyone at once (full) or a few users first (canary).
6. **Something wrong?** Roll back to the previous release, then fix forward.

One change per release: the next pull request waits until the change on staging is in
production or reverted. (Batching several changes: `release.batching` is `{{release.batching}}`.)

## Where things are

- Host recipe: `{{recipe.id}}`
{{#if urls.staging}}
- Staging: {{urls.staging}}
{{/if}}
{{#if urls.production}}
- Production: {{urls.production}}
- Health check path: `{{urls.healthPath}}`
{{/if}}
- Releases: the GitHub Releases page of this repository; tags use the `{{release.tagStyle}}` style.
{{#if when.web}}

**Which release is answering.** Every health check after a deploy or a rollback knows which
commit should be live and passes it to `.github/ship-safely/synthetic-check.mjs`
(`--expect-commit`). If the health path answers JSON with a `commit` field, such as
`{"ok": true, "commit": "<sha>"}`, it must name that commit (7 or more characters are enough), so
an old release or a stale cached copy is caught. Without the field the check passes on the status
alone and says it could not confirm the release; a placeholder such as `local` fails it. Put the
commit into the app at build time with `git rev-parse HEAD` (not `GITHUB_SHA`, which names the
default branch's head in a hotfix or a rollback); the host's own commit variables are often
missing when GitHub Actions uploads the build.
{{/if}}

## Checks on every pull request

| Check | Workflow | What it does |
|---|---|---|
| `ci` | `.github/workflows/ci.yml` | Install, lint, typecheck, unit tests, build. Fails when no tests ran. |
| `security` | `.github/workflows/security.yml` | Looks for leaked secrets, known-vulnerable packages and risky code. |
| `qa` | `.github/workflows/qa.yml` | Smoke tests (`tests/smoke/*.e2e.js`, found through `tests/smoke/playwright.config.mjs`) in a real browser against the app started on the runner (`commands.start`); nothing is deployed and no deploy secret is used. Switched off for mobile apps. |
| `stress` | `.github/workflows/stress.yml` | A small load test (`tests/load/smoke.js`) against the app started on the runner. Never against production. Switched off for mobile apps or when `stress.enabled` is false. |

**Tests must really run.** The `ci` check fails when the test step ran no tests, so a green check
always means tests ran and passed. The test command must write a JUnit XML report into
`reports/junit/`:

```
{{commands.test}}
```

**"ship-safely is not fully set up".** Every workflow first looks for a `__FILL_ME__` marker: a
setting that is still blank. The error names it. Fill it in `ship-safely.json` and generate the
files again.

## Staging

Every merge into `main` runs `.github/workflows/deploy-staging.yml`: it deploys that exact commit
to staging{{#if when.web}}, checks the health path, runs the smoke tests{{/if}}{{#if when.stress}}, runs a
small load test ({{stress.vus}} virtual users for {{stress.duration}}, p95 under
{{stress.p95Ms}} ms, error rate under {{stress.maxErrorRate}}){{/if}} and comments on the pull
request.

Then someone checks the change on staging: Claude (with a test plan written from the change) or
you (with a checklist). When it works, add the label `staging-verified` to the merged pull
request. The label only counts if it was added **after** the latest successful staging deploy of
that commit; if staging was deployed again, check again, then remove the label and add it again.
Never add it to get past the release gate.

If staging shows a problem, nothing reached your users: revert the change with its own pull
request, then make a fresh fix.

## Production

Production only changes when someone starts `.github/workflows/deploy-production.yml` by hand
(GitHub, Actions, deploy-production, Run workflow) or Claude starts it after you said yes. Start
it on `main`: it refuses any other branch.

**Before the first release: the baseline (once).** The release gate and every rollback start
from the last release, so the commit production already runs is recorded as the first release
before any change ships. A repository admin does this once:

1. Confirm production already runs the head of `main` (the host's deploy history). The baseline
   deploys nothing, so it must already be live.
2. Start it from `main`:
   `gh workflow run deploy-production.yml --ref main -f mode=baseline -f rollout=full`

It records a release (a tag and a GitHub Release for that commit, once the production reviewer
approves, where your plan has one); it does not deploy. It is refused once any release tag,
`rolled-back/` marker or GitHub Release exists, and for anyone but an admin.

| Input | Meaning |
|---|---|
| `hotfix_sha` | `mode` `hotfix` only: the full commit SHA (40 characters) at the head of the hotfix pull request. Leave it empty for `single` and `batch`: they release `main` as it is when the run starts (the commit the run was started on). |
| `rollout` | `full` = everyone at once. `canary` = one canary step. |
| `percent` | Canary only: this step's percentage, one of `{{canary.steps}}`. Empty = the first step. |
| `mode` | `single` = one change. `batch` = every change since the last release. `hotfix` = the hotfix commit in `hotfix_sha`. `baseline` = the one-time first release above. |
| `flag` | Feature-flag canary only: the flag name without `ROLLOUT_`. |
| `version` | The release number to create. Empty = worked out from the last release. |
| `canary_id` | Later canary steps on Vercel or EAS: the id the first step printed in its summary. |

**Never re-run a production or rollback run** (the "Re-run" button, or `gh run rerun`). Every
job of `deploy-production.yml` and `rollback.yml` refuses a re-run in its first step: a re-run
reuses the first attempt's plan (the gate's, or the rollback pick job's choice) and the old commit
of `main`, so it could put an older release over a newer one. Start a fresh run instead, for example
`gh workflow run deploy-production.yml --ref main -f mode=single -f rollout=full`.

The first job is the release gate (`.github/ship-safely/release-gate.mjs`). It refuses to deploy
unless the commit came through a merged pull request whose checks passed, was deployed to staging
successfully, and was signed off with `staging-verified` after that deploy. In `single` mode the
commit must also be the newest on `main`, with no other change since the last release. When it
refuses, it lists every reason.

Then the deploy job releases the commit, checks production's health, and, if anything fails after
production started changing, puts the previous release back by itself. When the rollout reaches
100%, the commit is tagged and a GitHub Release lists the pull requests in it.

**Canary.** This app's canary method is `{{recipe.canaryMethod}}`, with steps `{{canary.steps}}`.
Each step is a separate run, started only after a check and a yes; nothing widens by itself.
Only the first step deploys, so a later step refuses unless production still runs its commit: if
something was merged to the default branch or a rollback ran since the last good step, start the
canary again from the first step.
{{#if when.canaryFlag}}
The canary is a feature flag: the new code path is wrapped in a flag check (the helper is
`rollout.mjs`), and the workflow sets `ROLLOUT_<FLAG>` on the host to the step's percentage. For a
flag named `newCheckout-v2` the variable is `ROLLOUT_NEW_CHECKOUT_V2` and the `flag` input is
`newCheckout-v2`. A flagged change always starts at the first step.
{{/if}}
{{#if when.canaryNative}}
The canary is the host's own traffic split: each step sends that share of visitors to the new
release. Some hosts need a paid plan for it (see the host's notes); without it, use the
feature-flag canary instead.
{{/if}}
{{#if when.canaryOta}}
The canary is an over-the-air update rollout: each step gives the update to that share of app
users. Later steps need the update group id from the first step (`canary_id`).
{{/if}}
{{#if when.canaryNone}}
No canary method is available for this app, so every release is full, with the health check and
a rollback ready.
{{/if}}

## When production is broken

Roll back first, fix afterwards. Run `.github/workflows/rollback.yml` (GitHub, Actions, rollback,
Run workflow):

- leave `tag` empty to put back the release before the live one, or give a release tag such as `v1.3.0`;
- while a canary is part-way, give the tag of the live release (the canary has no tag yet);
- feature-flag apps: `flag` also switches the flag off; `flag_only` with `flag` and `sha` only
  switches it off, without redeploying anything else;
- after a failed deploy whose summary says the rollback did not finish, run exactly the command
  the summary prints. It names the tag: the failed deploy was never tagged, so an empty tag would
  put back one release too many and mark the good one as rolled back.

Releases that were rolled back get a `rolled-back/<tag>` tag and are skipped from then on. A
rollback that did not put the release back marks nothing (one that put it back but could not
switch a flag off still marks, and says so). Then fix forward with a normal pull request.

## Hotfixes

When rolling back is not enough:

1. Branch `hotfix/<name>` from the **last release tag**, not from `main`.
2. Make the smallest fix. Do not change anything under `.github/` (the gate refuses it).
3. Open a pull request into `main`. `ci` and `security` must pass.
4. Stage it: `gh workflow run deploy-staging.yml --ref hotfix/<name>`, check it, and add
   `staging-verified` to the open hotfix pull request.
5. Release it: run deploy-production on `main` (it refuses any other branch) with `mode` `hotfix`
   and `hotfix_sha` set to the full commit SHA at the head of the hotfix pull request.
6. Merge it into `main` with a **merge commit** (not squash), so the released commit is in
   `main`'s history: until it is, the release gate refuses every release from `main`. The next release after that uses `mode` `batch`.

## GitHub protection

{{#if github.visibility}}
- Repository visibility: {{github.visibility}}
{{/if}}
{{#if github.plan}}
- GitHub plan: {{github.plan}}
{{/if}}
{{#if github.enforcement}}
- Enforcement: {{github.enforcement}} (`protection` = GitHub rules on `main`; `gate` = only the release gate in the pipeline, which is weaker: someone with write access can still push to `main` directly)
{{/if}}

Deploy secrets are stored in GitHub, never in the code. Where the plan has environments they are
environment secrets: a name ending in `_STAGING` in `staging`, one ending in `_PRODUCTION` in
`production`, and any other name in both. If a production deploy fails after it started, the same
approved production job puts the previous release back. On a private repository on GitHub
Free they are all repository secrets, which any workflow on any branch can read, so only people
trusted with production should have write access. Pull request checks use none of them.
{{#if recipe.secrets}}
Secrets this host needs (names only): `{{recipe.secrets}}`.
{{/if}}
{{#if secrets}}
Other secrets the deploy commands use: `{{secrets}}`.
{{/if}}
{{#if gaps}}

## Known gaps

ship-safely could not set up or separate everything. Listed in `gaps` in `ship-safely.json`:
{{gaps}}
{{/if}}
