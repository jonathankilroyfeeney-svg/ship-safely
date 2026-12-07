# Ship mode (every change)

One change goes from the user's request to production: branch, pull request, checks, merge,
staging, sign-off, production. Each step gets one plain line of explanation for the user. The
skill folder is written as `${CLAUDE_SKILL_DIR}` (see SKILL.md, "Paths").

## 0. Is anything waiting?

```
git fetch origin --tags
gh release list --limit 5
git tag --list "rolled-back/*"
```

The **live release** is the newest release tag (`v1.4.0`, or `v2026.12.05` with date tags) that
has no `rolled-back/<tag>` marker. `git log --oneline <live tag>..origin/main` lists what is on
`main`, and so on staging, but not yet in production.

- Nothing listed: go ahead.
- Something listed and `release.batching` is `false` (the default): first take out the entries
  that do not count (below). If anything is left, the new change can be built and its PR opened,
  but it does not merge until the waiting change is released or reverted. Tell the user why: "One
  change at a time, so if something breaks we know which change did it."

**What does not count as waiting.** Three kinds of entry are on `main` but are not a new change
waiting for production. Check each one with these commands; anything you cannot prove this way
counts as waiting.

1. **A release that was rolled back.** The commit is part of a release tag that has a marker:
   for each `<tag>` in `git tag --list "rolled-back/*"` (strip the `rolled-back/` prefix),
   `git merge-base --is-ancestor <commit> <tag>` succeeds. Those PRs were in production and were
   taken back out; the fix forward for them may merge. Once the fix forward is merged it is a
   normal waiting change.
2. **A hotfix merge-back.** The entry is a merge commit whose second parent is already in
   production: `git merge-base --is-ancestor <commit>^2 <live tag>` succeeds. That is the merge
   that brought a released hotfix back into `main`; it adds nothing production lacks.
3. **A revert pair.** The entry reverts another entry in the same list: its message has
   `This reverts commit <sha>.` with `<sha>` also listed, and the two cancel out:
   `git diff <sha>^ <sha> | git patch-id --stable` and
   `git diff <revert> <revert>^ | git patch-id --stable` print the same first word. Both entries
   then drop out.

The release after any of these must be `mode=batch`: the gate counts every commit since the live
release, so `mode=single` refuses. Before that release, every PR since the live release needs its
`staging-verified` label added again (see "Single or batch" below).

## 1. Branch

One change per branch. If the request mixes changes ("fix the login bug and add dark mode"),
say so and split them: each gets its own branch, PR and release.

```
git switch main
git pull --ff-only
git switch -c fix/login-redirect
```

Names: `fix/...` for a bug fix, `feat/...` for something new, `chore/...` for upkeep (dependencies,
config, docs). Short, lowercase, words joined with `-`. (`hotfix/...` is only for the hotfix flow
in [rollback-hotfix.md](rollback-hotfix.md).)

## 2. Build the change

Work with the user as usual. Then:

- Run the project's tests locally, the same command as `commands.test` in `ship-safely.json`. If
  anything fails, even a test that failed before your change, tell the user before pushing: `ci`
  will fail too. Fix it in its own `chore/` PR first, never by skipping or deleting it.
- Add or update a test that would have caught the bug, or that covers the new behaviour.
- If the change will go out behind a feature flag (decided in step 3; easiest to know before
  coding), wrap the new code path now: [risk-check.md](risk-check.md), "Feature-flag canary".
- Commit with a plain message (`fix: send users back to the page they were on after login`) and
  push: `git push -u origin fix/login-redirect`.

## 3. Risk check

```
git fetch origin
node "${CLAUDE_SKILL_DIR}/scripts/risk-check.mjs" --base origin/main
```

It compares `origin/main` with `HEAD` and prints `level` (low, medium, high), `reasons`,
`recommended` (full or canary) and `canary` (`available`, `method`, `note`). How to explain it,
the always-offer rule and the database migration rule: [risk-check.md](risk-check.md).

## 4. Open the pull request

Write the body to a temporary file outside the repo and run
`gh pr create --base main --title "fix: send users back after login" --body-file <file>`.
Body shape:

```
## What changes
One or two plain sentences.

## Risk: medium
- src/api/session.ts is in a medium-risk area.
Recommended release: canary (feature flag), 5% → 25% → 100%. Full rollout is also possible.

## How to check it on staging
- [ ] Log out, open /settings, log in: you land on /settings, not the home page.
- [ ] Log in from the home page: you land on the home page.
```

## 5. Checks

`gh pr checks <number> --watch` waits for `ci`, `security`, `qa` and `stress` (mobile apps: `ci`
and `security`). When one fails, read the log (`gh run view <run-id> --log-failed`; run ids from
`gh pr checks <number>` or `gh run list --branch <branch>`), explain it in plain words, fix it on
the same branch, push, and watch again.

| Failure | What it usually means |
|---|---|
| `check-filled` | A setup value is still blank (a `__FILL_ME__` marker). Fill it in `ship-safely.json` and render again ([setup.md](setup.md), step 6). |
| `assert-tests-ran` | **No tests ran.** Say exactly that. The test command wrote no JUnit report to `reports/junit/`, or found no tests. Fix the command or add the missing test; never call this a pass. |
| `security`: gitleaks | A secret is in the code. It is already on GitHub, so removing it is not enough: the user must revoke it and make a new one at the provider. Then remove it from the code and load it from an environment variable. |
| `security`: code scanning | CodeQL (public repos) or Semgrep (private repos) found a likely bug or unsafe pattern in the code, such as an injection or an unchecked redirect. The log names the rule, the file and the line. Fix the code; if it is a false positive, say why and ask the user before adding an ignore comment (`// nosemgrep: <rule id>`, or dismissing the CodeQL alert). On a pull request, Semgrep fails only on findings the change adds. |
| `security`: dependency audit | A package has a known vulnerability. Upgrade it (its own `chore/` PR if it is not part of this change). |
| `qa` | The smoke test failed: a page did not load, answered with an error, or logged a console error. |
| `qa`: the app did not build or start | It needs an environment variable (a database URL, an API key) that pull request checks do not have. Never add real secrets to the checks; follow [setup.md](setup.md), "Apps that need environment variables to build or start". |
| `stress` | The app, started on the runner, was too slow (p95 above the limit) or returned too many errors under a small load. |

Never re-run a failed check just to get lucky. If a test is flaky, say so and fix the test.

If the user wants `stress` switched off for good (for example a shared database), never do it in
one PR that also re-renders the workflows: the release gate would refuse it. Follow the three steps
in [staging-data.md](staging-data.md), "Turning stress off later".

## 6. Merge

Only when every check is green, nothing else is waiting (step 0), and the user said yes:
"Checks passed. Merge this into main? That deploys it to staging, not to your users."

```
gh pr merge <number> --squash --delete-branch
```

Never `--admin`, never a direct push to `main`.

## 7. Staging

The merge starts `deploy-staging.yml`: it deploys the merge commit to staging, checks the health
URL, runs the smoke tests and the small load test there (web apps), and comments on the PR.

```
gh pr view <number> --json mergeCommit --jq .mergeCommit.oid
gh run list --workflow deploy-staging.yml --branch main --limit 5 --json databaseId,headSha,status,conclusion
gh run watch <run-id> --exit-status
```

Use the run whose `headSha` is the merge commit. If it fails, explain why. A broken staging
deploy means this change cannot be released as it is: fix it with a new PR, or revert (step 8).

## 8. Verify on staging

`verification` in `ship-safely.json` says who checks: `claude`, `developer`, or `ask` (ask the
user each time: "Shall I test it on staging, or would you like to?").

**Claude tests it.** Use subagents, each with the staging URL (`urls.staging`), a summary of the
PR's diff and a written test plan:

- the smoke checks: pages load, no console errors, the health path answers;
- the change itself: reproduce the original bug's steps and confirm it no longer happens, or use
  the new feature end to end;
- nearby features that share code with the change still work;
- the host's logs for new errors, when the host exposes them.

They use a browser (Playwright or the browser tools) against **staging only**, with test
accounts, never real customer data. Each reports pass or fail with evidence (what was done, what
was seen). Post the result on the PR: `gh pr comment <number> --body-file <file>`.

**The developer tests it.** Write a checklist for this change: five to ten concrete actions, each
with the expected result. Setup steps (keys, flags, migrations) are listed apart and do not count,
and the short list in the PR body is a start, not this checklist. Post it on the PR as well and
wait for the user's answer.

**It passed.** Check that no staging deploy of that commit finished after the one that was
checked (step 7's list), then sign off:

```
gh pr edit <number> --add-label staging-verified
```

The release gate only accepts the label if it was added after the latest successful staging
deploy of the commit being released, and refuses while a staging run of it (a re-run included)
is still going or after it failed. If staging was deployed again later (a re-run, or another
merge in batch mode), check again, then remove the label and add it again:
`gh pr edit <number> --remove-label staging-verified`.

**It failed.** Production was never touched. Undo the change on `main` with a revert, through its
own PR:

```
git switch main && git pull --ff-only
git switch -c revert/login-redirect
git revert --no-edit <merge commit sha>
git push -u origin revert/login-redirect
```

(For a merge made with a merge commit instead of a squash, use `git revert -m 1 --no-edit <sha>`.)
Open the PR, let the checks pass, merge with a yes, and check staging is back to normal. Then
start a fresh fix on a new branch.

## 9. Production

Propose full or canary, with the reason, and ask. Where no canary can cover the change (CSS, static
page code, or code not wrapped in a flag), follow [risk-check.md](risk-check.md), "Always offer the
canary": recommend full, name the canary and why it does not apply, and do not ask "full or canary?".
Either way, ask a yes/no question that names the release before running anything.

> Staging looks good. Risk is medium (a changed API route), so I suggest a canary: 5% of users
> first, then 25%, then everyone, with a check between steps and your yes before each step. A
> full release (everyone at once) is also possible. Which do you want?

If the change has a migration, ask on its own, before the start question: "Is the migration applied
to production's database? Tell me 'done' when it is." Wait for that "done"; the yes that starts the
release is not a "done" ([staging-data.md](staging-data.md)). Never put the two in one question.
The run releases `main` exactly as it is when the run starts (the workflow only runs on `main`).
So first check that `main` is still the signed-off commit:
`git fetch origin && git rev-parse origin/main` must print the merge commit you named; if not,
say what was merged since and stop. Then, on a yes:

```
# everyone at once
gh workflow run deploy-production.yml --ref main -f rollout=full -f mode=single
# first canary step (percent left empty = the first step)
gh workflow run deploy-production.yml --ref main -f rollout=canary -f mode=single
# feature-flag canary: add the flag name, without ROLLOUT_
gh workflow run deploy-production.yml --ref main -f rollout=canary -f mode=single -f flag=newCheckout-v2
```

Optional: `-f version=1.4.0` to choose the release number (otherwise the next patch number, or
today's date with date tags). It must have the release shape and be above every existing release.

Follow the run: `gh run list --workflow deploy-production.yml --event workflow_dispatch --limit 3 --json databaseId,createdAt,url,status`,
take the run created after your command (the newest can still be an earlier run for a few
seconds), then `gh run watch <run-id> --exit-status`. Report each job in a line: gate, deploy, health check,
release.

- **Approval on GitHub.** Where the plan gives the `production` environment a required reviewer,
  the run waits. Tell the user: on github.com, the repo, Actions, this run, **Review deployments**,
  tick `production`, **Approve and deploy**. Never approve it for them.
- **The gate refused.** Read its reasons from the log and explain each one. Typical: the
  `staging-verified` label is missing or older than the latest staging deploy, a required check
  did not pass, `main` has commits after this one, or the release holds other changes (see
  "Single or batch").
- **The way back could not be built.** On most hosts the run first builds the release a failed
  deploy would put back (the `build-rollback` job). If that build failed, the deploy job stops
  at "Check the way back was built" and nothing is deployed. Read the `build-rollback` log,
  explain it (often a package registry outage, or a tool version that moved on since that
  release), fix what can be fixed, then start the release again.
- **The deploy failed.** If production had started to change, the last steps of the same deploy
  job put the previous release back by themselves (for a feature flag, they switch the flag off).
  Read the run summary (the run's page on GitHub, or `gh run view <run-id>`):
  - "Production was not changed": nothing to undo; explain the failure and fix it.
  - "Production was rolled back automatically": every rollback step succeeded. Say what production
    runs now.
  - "The rollback did not finish: run rollback.yml now": production may be half changed. Say so
    at once and offer, with a yes, exactly the command the summary prints (it names the release
    tag, or the flag and commit). Never offer it with an empty tag: the failed deploy was never
    tagged, so an empty tag would go one release too far back. See
    [rollback-hotfix.md](rollback-hotfix.md); the summary names the step where the rollback
    stopped, so read that step's log too.
  - "The rollback did not finish: there is no earlier release to go back to": rollback.yml has
    nothing to put back. Say so, and fix forward (or the user undoes the deploy in the host's
    dashboard).

### Canary steps

On a native canary (Vercel, Cloudflare), the run's health check asks the production URL, where
most requests still reach the old version: a pass says little about the new one. The evidence
for the new version is the host's logs or analytics for that deployment or version.

After each step, check before asking to widen: the run's health check passed, the host's logs or
error tracker show nothing new, and enough real traffic reached the new version (a few minutes
at least; longer for a quiet app). Traffic needs evidence: the time since the step's run finished
and a count of requests or events that reached the new code (for a flagged webhook, deliveries for
orders inside the percent); ask the user when you cannot see it. With none yet, or no route that
reaches the code, stay at this step and say so. If you cannot read the host's logs yourself, ask the user what
they show and wait for the answer; never say "no errors" about logs nobody looked at. If nobody has looked ("I don't know"), stay at
this step: say where to look (the host's logs page or error tracker) and do not ask to widen until
someone has. Widen without a look, or with no traffic evidence yet, only if the user asks for it after you say plainly what is unchecked or unproven; record their choice in a PR comment.
Then ask, with the real time and count (never "for a while"): "5% of users have had the new version for 15 minutes
with no errors. Widen to 25%?" On a yes, start the next step with the same inputs plus the percent:

```
gh workflow run deploy-production.yml --ref main -f rollout=canary -f mode=single -f percent=25 [-f flag=<name>] [-f canary_id=<id>]
```

- `main` must still be the canary's commit (nothing merged since), and no rollback may have run
  since the last good step: the plan refuses otherwise ("production may not be running ..."). Then
  tell the user what moved, and offer to start the canary again from its first step. If more than
  one pull request is now new since the last release, that restart is a `mode=batch` release, so
  every one of them needs its staging sign-off first.
  A hotfix canary passes the same `-f mode=hotfix -f hotfix_sha=<sha>` again.
- `canary_id`: Vercel and EAS only. The first step's run prints it in the run summary (open the
  run's URL) as part of the "Next canary step" line; for EAS, copy the update group id from the
  Canary step's log. Without it a later step would start a second canary, so the workflow refuses.
- Nothing widens by itself, and nothing reaches 100% without a yes.
- When the last step (100%) succeeds, the `release` job tags the commit and publishes a GitHub
  Release that lists the PRs in it. Tell the user the tag.
- If something looks wrong between steps, stop and offer a rollback ([rollback-hotfix.md](rollback-hotfix.md)).
- Feature flag at 100%: later, offer a small `chore/` PR that removes the flag check from the code.

### Single or batch

`mode=single` releases one PR: the gate refuses if anything else was merged since the live
release. Use `mode=batch` when `main` holds more than one PR since the live release:

- `release.batching` is `true` and several signed-off PRs are waiting;
- after a revert (the reverted PR and the revert PR are both still on `main`);
- after a rollback (the rolled-back PRs are still on `main`, and the fix forward ships with them);
- after a hotfix was merged back (the hotfix PR's merge commit is on `main`).

In batch mode the gate wants a `staging-verified` label on **every** PR since the live release,
each added after the latest successful staging deploy of the commit being released, and each PR's
required checks passed on its own head. So check staging with all of them in place, then re-label
every one of them, including the PRs whose release was rolled back, a reverted PR and its revert
PR, and the hotfix PR whose merge commit is on `main`:

```
gh pr edit <number> --remove-label staging-verified
gh pr edit <number> --add-label staging-verified
```

List them first with `git log --format="%h %s" <live tag>..origin/main` and
`gh pr list --state merged --search <sha>` for each commit, and tell the user which PRs go out
together and why. For a PR that was reverted, the label means "staging was checked with this PR
and its revert"; say so in a PR comment. Then release with `-f mode=batch` and the newest commit
on `main`.

## 10. Afterwards

Tell the user what is live (the tag), how to roll back if they see a problem ("just tell me
production is broken"), and anything they should watch.
