# Rollback and hotfix (production is broken)

**Rollback first, fix afterwards.** A rollback puts the last good release back in minutes and
needs no tests: that release already passed them. Then the real fix goes through the normal Ship
flow. A hotfix is for when rolling back is not enough. Every step that changes production needs
the user's explicit yes, even in a hurry; ask short questions and keep them moving.

## 1. What is broken, and what is live?

- Ask what the user sees (error page, a broken button, wrong data) and since when.
- Check production's health path. The repo has the check script the workflows use:
  `node .github/ship-safely/synthetic-check.mjs <production url> <health path>` (it only reads).
- What is live: `git fetch origin --tags`, `gh release list --limit 5`, and
  `git tag --list "rolled-back/*"` (releases already rolled back, so not live). The live release
  is the newest release the workflows trust: a release tag with no `rolled-back/` marker whose
  GitHub Release was published by a successful `deploy-production.yml` run on `main` for exactly
  that tag and commit (the setup baseline too). A released hotfix counts too, merged back or
  not. The plan step of deploy-production logs every tag it did not count and why.
- Is a canary running? `gh run list --workflow deploy-production.yml --limit 5`. A canary that
  has not reached 100% has no tag yet: the live tag is still the release before it.

Did a release just go out? Then it is the likely cause: offer a rollback. Nothing was released
recently? The cause may be outside the code (the host, a database, an expired key, a third-party
service). Say so, look at the host's status and logs with the user, and do not roll back blindly.

## 2. Rollback

Production deploys and rollbacks share one queue (the `production` concurrency group), and a
run waiting there holds its place. Before starting a rollback, reject any production deploy
still waiting for approval (Actions, the run, Review deployments, Reject), or the rollback waits
behind it; and do not start a production deploy while a rollback is waiting.

Offer it in one line: "Put back v1.3.0 (from Tuesday) now? It takes a few minutes and undoes the
release from today. Then we fix the bug properly." On a yes, pick the form that fits:

| Situation | Command |
|---|---|
| The last full release broke production | `gh workflow run rollback.yml --ref main` (empty tag = the release before the live one) |
| Go back to a specific release | `gh workflow run rollback.yml --ref main -f tag=v1.3.0` |
| A native canary (Vercel, Cloudflare) or OTA canary (EAS) is part-way | `gh workflow run rollback.yml --ref main -f tag=<live tag>`; on Vercel add `-f canary_id=<canary deployment URL>` |
| A feature-flag canary is part-way and the problem is behind the flag | `gh workflow run rollback.yml --ref main -f flag_only=true -f flag=<name> -f sha=<canary commit>`: switches `ROLLOUT_<NAME>` to 0, redeploys no other code |
| A feature-flag release broke something outside the flag too | `gh workflow run rollback.yml --ref main -f tag=<release to put back> -f flag=<name>`: puts the release back and switches the flag off |

While a canary is part-way, always name the tag: an empty tag means "the release before the live
one", which would go one release too far. The flag name is given without `ROLLOUT_`, exactly as it
was given to `deploy-production.yml` (`newCheckout-v2` for `ROLLOUT_NEW_CHECKOUT_V2`).

`flag_only` needs `sha` to be the commit production runs now. If that commit is not the live
release itself (a canary in progress), it must pass the release gate, as for a production deploy.

Follow it: `gh run list --workflow rollback.yml --event workflow_dispatch --limit 3 --json databaseId,createdAt,url,status`,
take the run created after your command (never just the newest: right after `gh workflow run`
that can still be an older rollback), then `gh run watch <run-id> --exit-status`. Where the plan gives `production` a required reviewer, the
user approves the run on github.com (Actions, the run, Review deployments). Web apps get a health
check on production after the rollback.

Only real releases can be put back: a release-shaped tag with no `rolled-back/` marker whose
GitHub Release was published by a successful `deploy-production.yml` run on `main` for exactly
that tag and commit. A changed workflow on any branch can create a tag and a
Release as `github-actions[bot]`, so that alone never counts. `rollback.yml` runs only on `main` (its first step refuses any other
branch), so always start it with `--ref main`.
After a successful rollback, the `mark` job tags every newer release `rolled-back/<tag>`, so the
next production deploy and the next rollback skip them. A rollback that did not put the release
back (or whose health check failed) marks nothing; one that put it back but could not switch a
flag off still marks, and its summary gives the `flag_only` command for the live release. The
same goes for a failed canary's automatic rollback that put the last release back but could not
switch the flag off: run that `flag_only` command, never an empty-tag rollback, which would go one
release further back.

**Never use "Re-run" on `deploy-production.yml` or `rollback.yml`.** Every job of both refuses
a re-run in its first step: a re-run reuses the first attempt's plan and the commit of `main` it
started on, so it could put an older release over a newer one. Start a fresh run with
`gh workflow run ... --ref main` and the inputs you need.

**The rollback failed.** Production may still be broken. Read `gh run view <run-id> --log-failed`
and explain it (an expired host token is common: the user makes a new one and updates the
secret). Meanwhile the host's own dashboard can usually restore an earlier deploy by hand: the
host file (`references/hosts/<host>.md`, "Rollback") gives the fastest manual way. The user does
that themselves; then write down what was done.

**An automatic rollback failed.** When a production deploy fails after it started changing
production, the same deploy job puts the previous release back in its last steps (it was already
approved, so it does not wait again). When the run summary says "The rollback did not finish:
run rollback.yml now", run exactly the command it prints (it runs in the `production`
environment) and read the log of the step the summary names. That command names the release
(`-f tag=...`, plus `-f flag=...` or `-f canary_id=...` when they apply). For a later flag step
of a single-mode canary it is `flag_only` with the flag and commit, and the summary also prints
the tag command to run if that is refused (once `main` has moved on); for a hotfix or batch
canary it is the last release's tag with the flag, because `flag_only` refuses those commits
(known limit 4). Never run it with an empty tag here: the failed deploy was
never tagged, so the newest release is still the one to put back, and an empty tag would put back
the release before it and mark it as rolled back. When the summary says there is no earlier
release to go back to, fix forward instead.

**Mobile.** EAS over-the-air updates roll back with `rollback.yml` like web (it republishes the
release tag's update). App Store and Google Play releases cannot be rolled back: pause the phased
release or halt the staged rollout, then fix forward (`references/hosts/mobile-stores.md`).

### After a rollback

Production is safe; now fix forward with a normal Ship ([ship.md](ship.md)). The rolled-back
change is still on `main`, so either revert it first (its own PR), or ship the fix on top of it;
either way the next release uses `mode=batch` and needs fresh `staging-verified` labels on every
PR since the release that was put back ([ship.md](ship.md), "Single or batch").

### Known limits

Each of these needs a person to notice it; here is the manual way out.

1. **Canary steps are not enforced in order.** Each step is a separate run, and whoever starts it
   picks its `percent`; nothing checks that the step before it ran or stayed healthy. A run with
   `percent=100` is a full release of that commit. What a later step does check: production still
   runs its commit (the newest production run that succeeded released it, and no rollback has run
   since). If the default branch moved or a rollback ran in between, it refuses; start the canary
   again from its first step. Before each step, look at the previous step's
   run and at production; if a step was skipped by mistake and something is wrong, switch the
   flag off (`flag_only`) or roll back as above.
2. **Production is healthy but tagging failed.** If the `release` job (the tag and the GitHub
   Release) fails after a successful deploy, the new build stays live while the records still
   name the older release, and nothing publishes it again by itself (a re-run is refused). Until
   it is fixed, an empty-tag rollback aims one release too far back. A tag or Release made by
   hand is never trusted, so create the tag for that exact commit with a fresh run that releases
   the same commit, while `main` has not moved:
   `gh workflow run deploy-production.yml --ref main -f mode=single -f rollout=full` (the mode the
   failed run used; a hotfix adds `-f hotfix_sha=<that commit>`). It passes the same gate,
   deploys the same commit again and publishes the tag. If that is not possible, roll back to an
   explicit tag: `gh workflow run rollback.yml --ref main -f tag=<last release>`.
3. **`flag_only` trusts the `sha` it is given** to be the commit production runs now (or a canary
   that passes the release gate). The workflow cannot ask every host what it is serving. Check
   the host's deploy history (or the health endpoint's `commit`, when it reports one) before you
   give it; if a wrong commit went live, put the live release back with
   `gh workflow run rollback.yml --ref main -f tag=<live release>`.
4. **A flag-only switch-off for a hotfix canary that is not merged back is refused**: the release
   gate checks the commit is on `main`, and that hotfix commit is not yet. The same goes for a
   batch canary (the gate checks one change) and for a single-mode canary once `main` has moved
   on. Restore a whole release instead:
   `gh workflow run rollback.yml --ref main -f tag=<release to put back> -f flag=<name>`.
   When a `flag_only` run switches the flag off but its health check fails, its summary says to
   check the app and prints the tag command for the release to put back if it is still broken.
5. **A rollback restored production but writing a `rolled-back/` marker failed** (the `mark`
   job). The replaced release still counts as live, so the next empty-tag rollback would pick the
   wrong target, and re-running the job is refused. A repository admin creates each missing
   marker by hand, on the commit of the replaced release (the rollback summary lists them):
   `gh api -X POST repos/{owner}/{repo}/git/refs -f ref=refs/tags/rolled-back/<tag> -f sha=$(git rev-parse <tag>^{commit})`.
   A marker only ever takes a release out of the trusted set, so a hand-made one is safe. Until
   then, always give `tag` to `rollback.yml`.

## 3. Hotfix

Use a hotfix when a rollback is not possible or not enough: there is no earlier release, the bug
is in the earlier releases too, or rolling back would undo something users need (for example a
database change). It is still its own branch and PR, but shorter:

- `ci` and `security` must pass before the release; `qa` and `stress` still run on the PR but the
  release does not wait for them (they must pass before the merge back);
- staging is checked with the smoke tests and the fix itself;
- full rollout is normal (a canary is still allowed).

### Steps

1. **Branch from the last release tag**, not from `main`, so a change waiting on staging cannot
   ride along:
   ```
   git fetch origin --tags
   git switch -c hotfix/checkout-crash <live release tag>
   ```
   On public repos and on Team or Enterprise, only repository admins can create `hotfix/*`
   branches. If the push is refused, an admin has to push it.
2. **The smallest fix that works.** Nothing under `.github/`: the release gate refuses a hotfix
   that changes workflows or ship-safely's scripts (ship those as a normal change). Add a test for
   the bug. Commit and push: `git push -u origin hotfix/checkout-crash`.
3. **Open the PR into `main`**: `gh pr create --base main --title "hotfix: stop the checkout crash" --body-file <file>`.
   Say in the body that it is a hotfix and which release it fixes. A risk check against the tag
   is useful: `node "${CLAUDE_SKILL_DIR}/scripts/risk-check.mjs" --base <live release tag>`.
4. **Checks**: `ci` and `security` run on every push to a `hotfix/` branch, on the hotfix
   commit itself, and only those push runs count for the hotfix release. Follow them:
   `gh run list --branch hotfix/checkout-crash --event push --limit 5 --json databaseId,workflowName,headSha,status,conclusion`,
   then `gh run watch <run-id> --exit-status` for the `ci` and the `security` run whose
   `headSha` is the hotfix head. The PR's own checks (`gh pr checks <number>`) test the hotfix
   merged with `main`, including any change waiting there, so they do not decide the hotfix
   release: a failure only they show comes from `main`. Say so, and fix it on `main` after the
   hotfix (it must pass before the merge back, step 8). While the PR conflicts with `main`,
   GitHub shows no PR checks at all. Never merge `main` into the hotfix before it is released:
   the release would then carry every change waiting on `main`, which is what a hotfix exists to
   keep out.
5. **Stage it** (staging now runs the hotfix instead of whatever `main` had):
   ```
   gh workflow run deploy-staging.yml --ref hotfix/checkout-crash
   gh run list --workflow deploy-staging.yml --branch hotfix/checkout-crash --event workflow_dispatch --limit 3 --json databaseId,headSha,createdAt,status,conclusion
   gh run watch <run-id> --exit-status
   ```
   Watch the run whose `headSha` is the hotfix head, created after your command; right after
   `gh workflow run` the newest run can still be an earlier one.
   `deploy-staging.yml` has no inputs: it always deploys the commit it runs on, and a hand run
   is only allowed on `hotfix/*` branches.
6. **Verify on staging** (smoke checks and the fix itself), then sign off on the **open hotfix
   PR**, after that staging deploy finished: `gh pr edit <number> --add-label staging-verified`.
7. **Release the hotfix commit**, on a yes. The run starts on `main` (`deploy-production.yml`
   refuses to run anywhere else, so a branch cannot bring its own copy of the workflow or the
   gate); the hotfix PR's latest commit goes in `hotfix_sha` (the full 40 characters, from
   `gh pr view <number> --json headRefOid --jq .headRefOid`):
   ```
   gh workflow run deploy-production.yml --ref main -f mode=hotfix -f hotfix_sha=<hotfix head sha> -f rollout=full
   ```
   The gate checks: an earlier release exists; the commit is the latest commit of an open PR
   from a `hotfix/` branch of this repo into `main`; it is based on the last release tag; nothing
   under `.github/` changed; it was deployed to staging by a hand run of `deploy-staging.yml`; the
   label came after that deploy; `ci` and `security` passed on the hotfix commit (its push runs). The new release is tagged, and its
   notes say it is a hotfix.
8. **Merge it back into `main` with a merge commit**, on a yes:
   ```
   gh pr merge <number> --merge
   ```
   Never `--squash` (or rebase): the release tag points at the hotfix commit, and only a merge
   commit puts that commit in `main`'s history. Until it is there, every release from `main` is
   refused (the release gate checks that the live release is in the released commit's history,
   so a later release cannot silently undo the hotfix). Before merging, `qa` and
   `stress` must have passed too. If GitHub reports a conflict, merge `main` into the hotfix
   branch (`git merge origin/main`), resolve, push, wait for the checks, then merge; the released
   commit stays in the history.

   **Squash-merged by mistake?** Then the PR is closed, `main` has the changes but not the
   released commit, and every release from `main` is still refused. Put the commit in with a
   new branch from the hotfix release tag, on a yes:
   ```
   git fetch origin --tags
   git switch -c chore/merge-back-<hotfix tag> <hotfix tag>
   git push -u origin chore/merge-back-<hotfix tag>
   gh pr create --base main --title "chore: merge hotfix <hotfix tag> back into main" --body-file <file>
   ```
   Say in the body that it only joins the released commit to `main`'s history: the squash commit
   already brought the changes, so merging it should leave the files on `main` as they are (GitHub's
   Files changed tab will still list the hotfix diff, because it compares against the older release). If GitHub reports a conflict, merge
   `main` into the branch (`git merge origin/main`) and resolve every conflict in favour of
   `main`. When the checks pass, merge it with `gh pr merge <number> --merge` (never
   `--squash`), then carry on with step 9.
9. **Afterwards**: the merge deploys `main` (any waiting change plus the hotfix) to staging, with
   the full staging checks. Check staging again. The next release uses `mode=batch`, with fresh
   `staging-verified` labels on every PR since the hotfix release, the hotfix PR included
   ([ship.md](ship.md), "Single or batch").
