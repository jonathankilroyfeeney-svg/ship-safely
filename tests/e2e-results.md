# Live end-to-end results

The skill was run for real on 2026-12-07, against a throwaway private GitHub repository on the
Free plan (so the pipeline gate, no environments) and two Netlify sites, one for staging and one
for production. The app was `examples/demo-app`: a static page plus Netlify Functions, with a
health endpoint that reports the commit its build was made from. Claude did the verifying
(`verification: claude`), and every change went through a pull request that an automated
reviewer had to approve with no open threads before it merged.

## Setup

| Step | Result |
|---|---|
| Detect, fill `ship-safely.json`, render | Pass after fixes (below). |
| Setup pull request checks: `ci`, `security`, `qa`, `stress` | First run: `security` and `stress` failed (below). Pass after the fixes. |
| Protection (`--apply`, private repo on Free) | Pass: the `staging-verified` label only, as documented. |
| First staging deploy | Pass. The health check confirmed the exact merge commit. |
| First production release | Refused by the gate, correctly: the first commit had no pull request and production had never run `main`. The documented way out (deploy `main` once by hand, then baseline) worked. |
| Baseline release | Pass: tagged `v0.1.0`, deployed nothing. |

## Ship scenarios

| # | Scenario | Result |
|---|---|---|
| 1 | Low-risk change, full rollout | Pass. Risk `low`, recommended full; released `v0.1.1`; production's health confirmed the commit. |
| 2 | Medium-risk change, feature-flag canary 5 → 25 → 100 | Pass. Risk `medium` (a function under `mediumPaths`), recommended canary. At each step, visitors in the expected buckets got the new code on production; the 25% step updated an existing flag (needs `env:set --force`); tagged `v0.1.2` only at 100%. |
| 3 | A change that breaks a unit test | Pass: `ci` failed on that test. |
| 4 | A change whose test command finds no tests (exits 0) | Pass: `assert-tests-ran` failed `ci` ("no tests ran: 0 tests"). |
| 5 | A production-only fault | Pass: staging passed, production's health check got 503 five times, the deploy job put `v0.1.2` back by itself and its health check confirmed `v0.1.2`'s commit. No tag for the bad release. The change was then reverted through its own pull request. |
| 6 | Manual rollback, no tag | Pass: `rollback.yml` put back `v0.1.1` (the release before the live one) and marked `rolled-back/v0.1.2`. |
| 7 | Hotfix | Pass: branched from `v0.1.1`; `ci` and `security` passed on the hotfix push; staged by hand; signed off on the open hotfix PR; released as `v0.1.3` with `mode=hotfix`; merged back with a merge commit, after which `v0.1.3` is in `main`'s history. |

## What the live run found and fixed

- **Mutable action tags.** The skill's own code scanning (Semgrep) blocks `@v4`-style tags,
  GitHub's own actions included, so a fresh setup could not pass its own checks. Every action is
  now pinned to a commit SHA with its version as a comment.
- **Dependabot cooldown.** Code scanning also asks for one; the template now waits 7 days.
- **k6 validation.** The k6 action loads the script without env first, so the load test's
  settings checks moved from the top of the file into `setup()`.
- **Netlify flag writes.** `netlify env:set` asks before overwriting an existing variable, so
  every canary step after the first would hang; every flag write now passes `--force`.
- **Re-runs.** A re-run of a production or rollback run reuses the first attempt's gate outputs
  and the old commit of `main`. Every job now refuses a re-run, and the gate trusts a release by
  its publishing run's first attempt, so a refused re-run cannot untrust a live release.
- **Health check.** It now confirms which release answered when the health response reports its
  `commit` (`--expect-commit`). A prebuilt Netlify deploy has no commit variable at run time, so
  the demo app writes the commit into its function at build time.
- Smaller fixes: staging runs queue instead of replacing each other; the test report check
  counts real test cases; the newest staging attempt decides the sign-off; rollback summaries
  always print an exact command that names the release; docs for the baseline release, the
  hotfix input and local smoke runs; a new test file is no longer rated as a new page.

## Host facts learned

- A new Netlify project can start with visitor access restricted (every page answers 401).
- On the free plan Netlify injects a "Powered by Netlify" script that cannot be switched off.
- Netlify's credit-based plans charge every production deploy, for the whole team. The run used
  up a free team's monthly credits, which paused production deploys for every site of the team.
- `netlify deploy --no-build` runs no build, yet still bundles functions and their imports.

## Not covered

- Netlify's "Lock to stop auto publishing" with a Git-linked site.
- GitHub plans with environments and required reviewers (the run used Free, private).
- Every host other than Netlify (their recipes stay `testedLive: false`).
