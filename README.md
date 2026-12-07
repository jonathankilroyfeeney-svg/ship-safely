# ship-safely

A skill for [Claude Code](https://code.claude.com) that helps you release updates to an app you
built with AI help, without breaking the live app.

You say "ship this fix". Claude does the git and GitHub steps for you, explains each one in plain
words, and stops to ask before anything risky happens (merging, going live, undoing a release).

## What it does

Every change goes through the same path:

```
 your change
     |
     v
 1. its own branch + pull request (one change, one PR)
     |
     v
 2. GitHub Actions checks the PR
      ci (lint, types, tests, build)  security  qa (browser smoke tests)  stress (small load test)
     |   all must pass before you merge
     v
 3. merge  ->  automatic deploy to STAGING (a separate copy of your app)
     |
     v
 4. staging is checked (by Claude or by you), then signed off
     |   label: staging-verified
     v
 5. release gate (refuses any commit that skipped steps 1-4)
     |
     +--> PRODUCTION, full rollout (everyone at once)
     |
     +--> PRODUCTION, canary (5% of users, then 25%, then 100%; each step needs your yes)

 Something wrong in production?   rollback (minutes)  or  hotfix (a fast, still-checked fix)
```

Works for web apps, servers and Expo mobile apps (over-the-air updates). Store releases for
iOS and Android are guided, not automated.

Health checks after every deploy and rollback can also confirm which release is answering: give
the app a health endpoint that returns `{"commit": "<sha>"}`, with the commit built in from
`git rev-parse HEAD`, and a check that sees an old release or a placeholder such as `local`
fails (and rolls production back). Without it, the checks look at the status only and say so.
Details: [setup.md](skills/ship-safely/references/setup.md), "A health endpoint that names its
commit".

## Install

Inside Claude Code, add this repository as a plugin marketplace, then install the plugin:

```
/plugin marketplace add jonathankilroyfeeney-svg/ship-safely
/plugin install ship-safely@ship-safely
```

Claude Code asks where to install it (just for you, or for everyone on a project). If it does not
show up right away, run `/reload-plugins`.

**Manual install (no plugin).** Copy the skill folder into your personal skills folder:

```
git clone https://github.com/jonathankilroyfeeney-svg/ship-safely.git
cp -r ship-safely/skills/ship-safely ~/.claude/skills/ship-safely
```

On Windows, copy `skills\ship-safely` to `%USERPROFILE%\.claude\skills\ship-safely`.

What you need first: [Node.js](https://nodejs.org) 20 or newer, `git`, and the GitHub command line
[`gh`](https://cli.github.com), logged in with `gh auth login`. You log in yourself; Claude never
sees your password.

Install steps follow the Claude Code docs:
<https://code.claude.com/docs/en/discover-plugins>.

## How to use it

Just talk to Claude in your app's folder. It has four modes and picks one from what you say.

**Setup** (once per app). Adds the checks and the pipeline in one pull request.

- "Set up safe releases for this app."
- "Add CI to this project so I can ship without breaking things."

**Ship** (every change).

- "Fix the typo in the footer and ship it."
- "Release the new checkout page, but roll it out to a few users first."
- "Deploy the update to production."

**Rollback** (production is broken). Puts the last good release back.

- "The site is down, roll back."
- "Undo the last release."

**Hotfix** (rolling back is not enough). A small fast fix, still checked.

- "Production is broken and the last release is not the cause. I need a hotfix for the login bug."

## Supported hosts

| Host (id) | Name | Tested live |
|---|---|---|
| `cloudflare` | Cloudflare Workers | no |
| `docker-vps` | Docker on your own server (SSH + Docker Compose) | no |
| `expo-eas` | Expo EAS Update (over-the-air) | no |
| `fly` | Fly.io | no |
| `generic` | Other host (you supply the commands) | no |
| `netlify` | Netlify | yes |
| `railway` | Railway | no |
| `render` | Render | no |
| `vercel` | Vercel | no |

"Tested live" means a real deploy on a real account has proven the recipe. Until then, the
commands come from each host's official docs (each recipe records the date it was checked) and
have been run only against test stand-ins. Treat a first release on any host as a trial run, and
tell Claude if a step fails. A command is left empty rather than guessed when no documented way
exists.

## GitHub plan limits

What GitHub can enforce depends on your plan and on whether the repository is public or private.

| Plan and visibility | Branch rules | Environments (staging, production) | Approval before production |
|---|---|---|---|
| Public, any plan | yes | yes | yes |
| Private, Free | no | no | no |
| Private, Pro | classic protection only | yes | no |
| Private, Team | yes | yes | no |
| Private, Enterprise | yes | yes | yes |

Where GitHub cannot enforce something, the release gate inside the pipeline is the only check.
It refuses to release a commit that did not come through a merged pull request with passing
checks and a staging sign-off. It is weaker than GitHub's own rules, and Claude tells you so once
during setup. Details, and where deploy secrets go on each plan:
[skills/ship-safely/references/github-plan-limits.md](skills/ship-safely/references/github-plan-limits.md).

## What it will never do

- Merge, deploy to production, widen a canary, roll back or change GitHub protection without your
  yes to that exact step. One yes covers one step.
- See, ask for, type or store a secret value. It names the secrets you need and tells you where
  to add them.
- Put two changes in one branch or pull request. Mixed requests get split.
- Call a check "passing" when no tests ran, write a test that checks nothing, or skip, delete or
  weaken a test or workflow to get green.
- Mark staging as verified without really checking the exact commit there.
- Run load tests against production.
- Push straight to `main`, use `--admin` merges, force push, deploy production from your laptop,
  or switch protection off to get a release out.
- Share data, secrets or third-party keys between staging and production without saying so
  loudly and recording the gap.
- Merge the next change while an earlier one is still not live (unless you turned batching on).
- Guess a deploy command. Commands come from the host recipe or the host's docs; if it is
  unknown, it asks.

## Security model: what it trusts

- **Production deploys and rollbacks run only from `main`.** `deploy-production.yml` and
  `rollback.yml` refuse at their first step on any other branch, so the workflow and the release
  gate that run are always the reviewed ones on `main`. A hotfix is released from `main` too,
  by passing its commit (`hotfix_sha`); the gate checks it is the head of an open `hotfix/` pull
  request. Where your plan has environments, `production` also only accepts `main`, and
  `staging` accepts `main` and `hotfix/*`.
- **Whoever can merge to `main` can change the pipeline.** A pull request needs no approval by
  default, so any single writer can merge a change to a workflow and then reach production
  secrets. The release gate counts a required check only from its own workflow file
  (`.github/workflows/ci.yml` for `ci`) and warns loudly when a release changes workflow files,
  but a pull request can still edit that file itself, and GitHub's own required checks match by
  job name, so a job named `ci` in another workflow file satisfies them. That is a GitHub limit.
  Once anyone else has write access, require at least 1 approval on `main` and add a CODEOWNERS
  entry for `.github/`.
- **On a private repository on the Free plan, anyone with write access can reach the deploy
  secrets.** There are no environments there, so deploy secrets are repository secrets, and
  anyone who can push a branch with a changed workflow can read them. Give write access only to
  people you trust with production. On private Pro, the same holds for the staging secrets
  through `hotfix/*` branches.
- **Project code is built away from the deploy secrets, on most hosts.** The install and build
  (where a malicious dependency's install script would run) happen in a job with no environment
  and no secrets; the deploy job only unpacks those files, refuses them if a symlink in them
  points outside, installs the host CLI pinned to an exact version with install scripts off
  (Railway's CLI downloads its program in its install script, so that one runs, before any
  secret is in the step), and deploys. Each deploy step gets only its own environment's secrets: staging never sees a
  `*_PRODUCTION` name. Three hosts cannot work that way, because their own deploy command builds
  the project with the token present: Vercel (`vercel pull` and `vercel build`), Expo EAS Update
  (bundling the update) and Cloudflare Workers (Wrangler bundles the Worker). On those, the
  install and build run in the deploy job, next to the token, and each host's notes say so. A
  dependency you do not trust can then read that token: keep dependencies reviewed (Dependabot
  pull requests go through the same checks). Docker VPS builds its image in the deploy job, but
  the Dockerfile's steps run in Docker's build containers, which get none of the job's secrets.
- **Anyone who can add labels can sign off staging.** There is no approver list: a solo
  developer signs off their own work. The release gate only accepts the `staging-verified` label
  when it was added after the latest staging deploy of the released commit finished, and prints
  who added it, so you can see it afterwards.
- **Release tags mark what is live, but a tag alone is never trusted.** Where rulesets exist,
  setup adds a tag ruleset so only admins and GitHub Actions workflows can create, move or delete
  `v*` tags and `rolled-back/*` markers. The GitHub Actions exception covers every workflow run,
  so a writer who changes a workflow on their own branch can still create such a tag and a
  GitHub Release (made by `github-actions[bot]`, like a real one); only reviewing workflow
  changes closes that. On private Pro and Free, tags cannot be protected at all. So a forged tag
  is ignored, never trusted: neither the tag, nor the commit it sits on, nor a Release made by
  `github-actions[bot]` proves anything. A release tag (with a published GitHub Release and no
  `rolled-back/` marker) counts only when its Release was published by a successful run of
  `deploy-production.yml` that ran a commit in the default branch's history (so the reviewed
  workflow, with its release gate, ran) and released exactly that tag and commit: the Release
  names the run, the run's title names the commit, and its release job names the tag and the
  commit. The baseline release made at setup comes from such a run too (`deploy-production.yml`
  in `baseline` mode, which only a repository admin can start, only while the repository has
  no release tag, marker or Release at all, and in the `production` environment). Who
  published or edited a Release counts for nothing, and neither does where the tag sits: a tag
  moved to another commit no longer matches its run. Only such a release can be the live
  release, the automatic rollback target or a `rollback.yml` target; every other tag is skipped
  with a line in the log saying why. A tag is skipped only on an answer that proves it is not
  such a release (including a run GitHub says no longer exists). When GitHub cannot answer (an
  outage, a rate limit), the workflow stops with "could not work out which tags are releases"
  instead of quietly working from a shorter list. Deleting every release tag and Release does not
  reopen the baseline for a writer: only an admin can start it.

  A writer can still take a real release out of that trusted set: forge a `rolled-back/*`
  marker, move or delete its tag (through the GitHub Actions exception, or on any plan without
  tag rules), edit its Release text, or delete its `deploy-production.yml` run on the Actions
  page. That cannot put unreviewed code into production, but it changes what gets rolled back:
  `rollback.yml` with no tag and the automatic rollback aim at an older release, and while an
  unmerged hotfix is live, a later release from `main` passes the history check and undoes it.
  Deleting a `rolled-back/*` marker makes a known-bad release a rollback target again. None of
  this goes beyond what any writer can already do by merging a workflow change, and the
  protections are the same: at least 1 approval and a CODEOWNERS entry for `.github/` once
  others can write. The workflows log every tag they skip and why.

## Behaviour testing

The skill was run against realistic scenarios (a one-line fix, a payments change, an unknown host,
production down, a request to "just push to main", and more) and graded against a checklist. The
results, including failures and fixes, are in
[tests/scenarios/RESULTS.md](tests/scenarios/RESULTS.md).

## Roadmap

- Store automation for App Store and Google Play releases (today these are guided steps).
- A reusable GitHub Action, so the pipeline can be updated without copying files.
- An optional allow-list of approvers who may sign off staging.

## Contributing

```
npm ci
npm test
```

`npm test` runs every test, including renders of the workflows for each sample project. Pull
requests also run the tests on Node 20 and 22, lint the rendered workflows with actionlint and
scan for leaked secrets with gitleaks.

Maintainers can also run `npm run check:personal`, an optional check that needs a private patterns
file kept out of the repository. `.personal-allow` lists the exact public strings it lets through,
such as this repository's own address.

## License

MIT, see [LICENSE](LICENSE).
