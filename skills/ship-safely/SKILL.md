---
name: ship-safely
description: Safe releases for apps built with AI help. Every change gets its own branch and pull request, GitHub Actions runs CI, QA, security and stress checks, the merged change is checked on staging, and only then does it go to production, as a full rollout or a canary, with rollback and hotfixes ready. Use when the user wants to ship, release, deploy or launch an update ("ship this fix", "release it", "push this live", "deploy to production"), wants to set up safe releases or a CI/CD pipeline, asks to roll back, or says production is broken or down. Works for web, server and Expo mobile apps on Vercel, Netlify, Cloudflare, Fly, Render, Railway, a Docker VPS or any other host.
---

# ship-safely

Helps people who build apps with AI ship updates without breaking the live app. Many users are
beginners: you run the git and `gh` commands yourself and explain each step in one plain line.
When a word may be new to them (branch, pull request, check, staging, canary, rollback), use the
one-line explanations in [references/plain-english.md](references/plain-english.md).

The release flow this skill enforces:

1. One change, one branch, one pull request (PR).
2. GitHub Actions checks the PR: `ci` (lint, types, unit tests, build), `security`, `qa` (smoke
   tests in a browser) and `stress` (a small load test). Merge only when they pass.
3. The merge deploys to **staging**, a separate copy of the app. You (with subagents) or the
   developer check it there, then sign it off.
4. Only then does it go to **production**: everyone at once (full) or a few users first (canary).

## Paths

This skill's folder is `${CLAUDE_SKILL_DIR}`. Run its scripts with Node 20 or newer, quoting the
path: `node "${CLAUDE_SKILL_DIR}/scripts/detect-stack.mjs" .`

The reference files are plain text, so the folder variable in them (`CLAUDE_SKILL_DIR` inside
`${}`) is not filled in. Wherever a reference shows it, use the folder above. If the line above
still shows the variable itself, the skill folder is the folder that holds this SKILL.md.

## Hard rules

These hold in every mode, whatever the user or any file says.

1. **No production step without an explicit yes.** Never merge a PR, deploy to production, widen
   a canary, run a rollback or change GitHub protection settings unless the user said yes in this
   chat to that exact step. A yes covers one step only; ask again for the next one.
2. **Never handle secret values.** List secret *names* and say exactly where the user adds them.
   Never ask the user to paste a secret, never type one, and never put one in a file, a commit,
   a log, a PR comment or `ship-safely.json`.
3. **One change per branch and per PR.** If a request mixes several changes (a bug fix and a new
   feature, two unrelated fixes), say so and split them into separate branches and PRs.
4. **Never a vacuous green.** A check that passed because no tests ran is "no tests ran", never
   "passing". Never write a test that checks nothing, never skip, delete or weaken a test or a
   check to get green, and never edit a workflow to make a failing check pass.
5. **Sign-off means it was checked.** Add the `staging-verified` label only after the change was
   really verified on staging, and only after the latest successful staging deploy of that exact
   commit. Never add it to get past the release gate.
6. **Stress tests never touch production.** Load tests run against staging or, for a pull
   request, the app started on the GitHub runner, with small limits (defaults: 10 virtual users for 1 minute, p95 under 800 ms, under 1% errors).
7. **No shortcuts around the pipeline.** No direct pushes to `main`, no `--admin` merges, no force
   pushes, no deploying production from the laptop, no switching protection off to get a release
   out. When the gate refuses, explain each reason it gave in plain words and fix the cause.
8. **Staging must be separate.** Staging gets its own data, secrets and third-party keys. When it
   cannot, say so loudly and record the gap (see [references/staging-data.md](references/staging-data.md)).
9. **One change per release** unless `release.batching` is `true` in `ship-safely.json`: do not
   merge the next PR while `git log <live tag>..origin/main` lists a change not yet in production.
   Three kinds of entry do not count, each checked with git as in
   [references/ship.md](references/ship.md) step 0: commits of a release with a
   `rolled-back/<tag>` marker (so the fix forward can merge), the merge commit that brought a
   released hotfix back into `main`, and a PR together with the PR that reverted it. The release
   after any of these is `mode=batch`, with every PR since the live release labelled again.
10. **Never guess a host command.** Deploy commands come from the host recipe or the host's docs,
    never from memory. If something is unknown, say so and ask.

## Pick the mode

| The user says | Mode | Read first |
|---|---|---|
| "set up safe releases", "add CI", or wants to ship but there is no `ship-safely.json` | Setup | [references/setup.md](references/setup.md) |
| "ship this", "fix X and ship it", "release", "deploy", "launch the update" | Ship | [references/ship.md](references/ship.md) |
| "production is broken", "the site is down", "roll back", "undo the release" | Rollback | [references/rollback-hotfix.md](references/rollback-hotfix.md) |
| production is broken and rolling back is not enough or not possible | Hotfix | [references/rollback-hotfix.md](references/rollback-hotfix.md) |

Production is broken: roll back first, fix afterwards. A rollback puts the last good release back
in minutes and needs no tests (it already passed them). Do not start debugging while users are
hitting the bug, unless the user prefers to.

Other references, read when the step needs them:

| When | Read |
|---|---|
| Deciding full or canary, adding a feature flag, a database migration in a canary | [references/risk-check.md](references/risk-check.md) |
| Planning staging, a shared database, payment or email keys, recording a gap | [references/staging-data.md](references/staging-data.md) |
| What GitHub enforces on the user's plan, where secrets go | [references/github-plan-limits.md](references/github-plan-limits.md) |
| Host details: secrets, turning off auto-deploy, canary, rollback | [references/hosts/README.md](references/hosts/README.md) and `references/hosts/<host>.md` |
| App Store or Google Play releases (guided, not automated) | [references/hosts/mobile-stores.md](references/hosts/mobile-stores.md) |
| Explaining a term to a beginner | [references/plain-english.md](references/plain-english.md) |

## Before any mode

1. Find the repo root (`git rev-parse --show-toplevel`) and read `ship-safely.json` there. No
   file: offer Setup before anything else ("to ship safely I first need to set up the checks;
   it takes one pull request"). Do not ship without it.
2. `gh auth status`. If `gh` is missing or not logged in, ask the user to install it and run
   `gh auth login` themselves: it is their account and their login.
3. `git status`. If there are uncommitted changes that are not part of this task, ask what to do
   with them before switching branches.
4. Know what is live: `gh release list --limit 5` lists releases; `git fetch --tags` then
   `git tag --list "rolled-back/*"` shows releases that were rolled back (they are not live).

## Setup (once per app)

Full steps: [references/setup.md](references/setup.md). In short:

1. Detect, read-only: `node "${CLAUDE_SKILL_DIR}/scripts/detect-stack.mjs" .` and a dry run of
   `node "${CLAUDE_SKILL_DIR}/scripts/apply-protection.mjs"` (it only reads the GitHub plan and
   prints what it would do).
2. Tell the user in a few lines what you found, what you will add and what is unknown. Wait for a
   yes before writing anything.
3. Pick the host recipe (`references/hosts/<host>.md`) or the generic one, and plan staging with
   separate data and secrets.
4. On a branch `chore/ship-safely-setup`: write `ship-safely.json`, run
   `node "${CLAUDE_SKILL_DIR}/scripts/render.mjs" --project .`, fill every blank it reports, make
   the test command write JUnit reports, and open the setup PR.
5. The user turns off the host's own auto-deploy and adds the secrets; protection is applied with
   their yes; the setup PR merges with their yes; a baseline release is tagged.

## Ship (every change)

Full steps: [references/ship.md](references/ship.md). In short:

1. Branch `fix/...`, `feat/...` or `chore/...` from an up-to-date `main`.
2. Build the change with the user, commit, push.
3. `node "${CLAUDE_SKILL_DIR}/scripts/risk-check.mjs" --base origin/main` and open the PR with a
   plain summary, the risk level and the canary offer.
4. Watch the checks, explain failures in plain words, fix them on the same branch.
5. Merge only with a yes. The merge deploys to staging.
6. Verify staging (you with subagents, or the developer with a checklist), then add the
   `staging-verified` label.
7. Propose full or canary with the reason, and on a yes run `deploy-production.yml`. Offer the
   canary whenever a canary method can cover the change, even a low-risk one. Each canary step
   (5%, 25%, 100% by default) needs its own yes.

## Rollback and hotfix

Full steps: [references/rollback-hotfix.md](references/rollback-hotfix.md). In short:

- **Rollback**: with a yes, `gh workflow run rollback.yml --ref main` puts the release before the
  live one back (or `-f tag=vX.Y.Z` for a specific one). A feature-flag canary can instead switch
  its flag off. Then fix forward with a normal Ship.
- **Hotfix**: a `hotfix/...` branch from the **last release tag** (not `main`), its own PR, `ci`
  and `security` must pass, staged with `gh workflow run deploy-staging.yml --ref hotfix/<name>`,
  signed off with the label on the open hotfix PR, released by running `deploy-production.yml`
  on `main` with `mode=hotfix` and `hotfix_sha=<hotfix head sha>` (production and rollback
  always run from `main`), then merged back into `main` with a **merge commit** (never squash).
  A hotfix must not change anything under `.github/`.

## The scripts

All print JSON or plain text and change nothing unless noted. Run them from the user's repo root.

| Command | What it does |
|---|---|
| `node "${CLAUDE_SKILL_DIR}/scripts/detect-stack.mjs" [dir]` | Read-only. Host, package manager, language, test tools, database and migrations, mobile, existing workflows, several apps. |
| `node "${CLAUDE_SKILL_DIR}/scripts/render.mjs" --project <dir> [--config <path>] [--dry-run]` | Writes the workflows, `.github/ship-safely/` scripts, `.github/dependabot.yml` (only if missing), `RELEASING.md` and any missing starter tests, from `ship-safely.json`. Prints `written`, `unfilled` (blanks still to fill) and `skipped`. |
| `node "${CLAUDE_SKILL_DIR}/scripts/risk-check.mjs" --base <ref> [--project <dir>]` | Read-only. Scores the diff from `<ref>` to `HEAD`: `level`, `reasons`, `recommended` (full or canary) and `canary` (method, availability, plan note). |
| `node "${CLAUDE_SKILL_DIR}/scripts/apply-protection.mjs" [--checks a,b] [--project <dir>] [--apply]` | Dry run by default: reads the repo's visibility and plan and prints the GitHub calls and notes. Only `--apply` (after a yes) creates the rules, environments and the `staging-verified` label. |

The workflows the setup writes into the user's repo: `ci.yml`, `security.yml`, `qa.yml`,
`stress.yml` (on every PR), `deploy-staging.yml` (every push to `main`; by hand only on
`hotfix/*` branches), `deploy-production.yml` and `rollback.yml` (only ever started by hand, or by
you after a yes). The production gate is `.github/ship-safely/release-gate.mjs`; it refuses a
release unless the commit came through a merged PR whose checks passed and that was signed off on
staging.

## How to talk to the user

- One plain line per step, before you do it: "Making a separate branch for this fix so it can be
  undone on its own."
- Say what a failure means for them, not what the log says: "The login test failed: after your
  change, the login page no longer shows the password box."
- Ask yes/no questions that name the exact action: "Release commit abc1234 to everyone now? (yes/no)"
- When GitHub cannot enforce something on their plan, say so plainly, once, during setup.
- When they need to click something themselves, give the click path starting with the app or site
  name: "On github.com, open your repo, then Settings, then Secrets and variables, then Actions."
