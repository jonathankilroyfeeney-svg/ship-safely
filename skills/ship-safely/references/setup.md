# Setup mode

Once per app (and again when the host or stack changes). The goal: GitHub Actions is the only
thing that deploys, every change goes through checks and staging, and the user knows exactly
what is enforced on their GitHub plan and what is not.

Commands below run from the user's repo root. The skill folder is written as
`${CLAUDE_SKILL_DIR}` (see SKILL.md, "Paths").

## 0. Before you start

- The repo must be on GitHub, with `gh` logged in (`gh repo view --json nameWithOwner,visibility,defaultBranchRef`).
- The default branch must be `main`: the workflows deploy staging from `main` and roll back to
  releases on `main`. If it is `master` or another name, tell the user and offer to rename it
  (on github.com: the repo, Settings, General, Default branch, the pencil icon). Renaming is
  their decision; do not do it without a yes.
- Node 20 or newer locally, for the skill's scripts.
- A clean working tree (`git status`). Ask about stray changes before switching branches.

## 1. Detect (read-only)

```
node "${CLAUDE_SKILL_DIR}/scripts/detect-stack.mjs" .
node "${CLAUDE_SKILL_DIR}/scripts/apply-protection.mjs"
```

The second command is a dry run: it reads the repo's visibility and the owner's GitHub plan
(the organization's plan for organization repos) and prints what it *would* do. It changes
nothing without `--apply`. Its first line reads like
`Dry run: example-org/example-app (private, plan free) -> gate`.

What `detect-stack.mjs` prints, and what to do with it:

| Field | Use |
|---|---|
| `host`, `hosts` | The recipe to use. `host` is null when none or several were found; ask the user. |
| `ambiguous`, `multipleApps` | v1 handles one deployable app per repo. With several apps (a monorepo with more than one `package.json` or `pyproject.toml` below the root), say so and stop unless the user picks one app that is the only thing this repo deploys. Two host files: ask which one is real. |
| `packageManager`, `language` | Install and test commands. |
| `testTools`, `hasTests` | The test command, and whether a first real unit test is needed (step 5, "The test command"). |
| `database.kind`, `database.migrations` | The staging data plan, and a warning that migrations need care in a canary. |
| `mobile.expo`, `mobile.eas` | Expo app: the `expo-eas` recipe (over-the-air updates) and/or store releases. |
| `existingWorkflows` | Files the setup would overwrite or that may deploy on their own (step 2). |

Also ask, because no file says it:

- The host plan, when the recipe's canary needs a paid plan (Vercel's rolling releases need Pro
  or Enterprise; see `references/hosts/vercel.md`).
- Who checks staging by default: Claude, the developer, or ask each time.

## 2. Explain and confirm

Before writing anything, send one short summary and wait for a yes. For example:

> Here is what I found: a Vite web app on Netlify, npm, Vitest tests, a Supabase database with
> migrations, a private repo on GitHub Free.
> I will add, in one pull request: 7 GitHub Actions workflows (checks on every PR, staging on
> every merge, production and rollback only when you say so), a `ship-safely.json` settings file,
> a starter smoke test and load test, and `RELEASING.md` with the steps in plain English.
> You will need to: create a second Netlify site for staging, a second Supabase project for
> staging data, turn off Netlify's automatic publishing, and add the secrets I list by name (3
> for Netlify, plus your app's own Supabase settings).
> GitHub Free does not protect `main` on private repos, so the protection is a gate inside the
> pipeline. It is weaker; I will explain.
> Unknown: your health-check URL. OK to go ahead?

Existing workflows: `render.mjs` overwrites `.github/workflows/ci.yml`, `security.yml`, `qa.yml`,
`stress.yml`, `deploy-staging.yml`, `deploy-production.yml` and `rollback.yml`. If any of these
names already exist, show the user what is in them and agree what to keep (move a job into a new
file with another name, or let it be replaced). Any other workflow that deploys on its own (on
push to `main`, for example) bypasses staging and the gate: with a yes, remove it or turn its
trigger into `workflow_dispatch`, in the setup PR.

Code scanning in `security.yml` is CodeQL on public repos and Semgrep on private ones. Semgrep
runs with `--config auto`, which fetches its open-source rules from semgrep.dev and sends
Semgrep usage metrics (no source code); tell the user on a private repo. On pull requests it
fails only on findings the change adds; the weekly run reports everything.

## 3. Pick the recipe

Read `references/hosts/README.md` (how recipes work) and the host's file in full:
`references/hosts/<id>.md`. Recipe ids: `netlify`, `vercel`, `cloudflare`, `fly`, `render`,
`railway`, `expo-eas`, `docker-vps`, `generic`. The `host` value in `ship-safely.json` must be
one of these ids.

- **Known host**: leave `commands.deployStaging`, `commands.deployProduction` and
  `commands.rollback` as `null` in `ship-safely.json`; the recipe fills them. A value there
  replaces the recipe's command, so only set one when the user's setup really differs.
- **Unknown host** (the fallback, `generic`): every deploy command is blank. Ask for them one at
  a time, in plain words, each time with the offer: "What command deploys your app to the staging
  copy? If you don't know, I can look it up in <host>'s official docs with you." Never write a
  command from memory. Put them in
  `commands.deployStaging`, `commands.deployProduction` and `commands.rollback` (it redeploys
  the checked-out release tag; the variables it can use are in `references/hosts/README.md`),
  and the names of the secrets they use in `secrets`.
  The feature-flag canary also needs a "set one production variable and redeploy" command, which
  `ship-safely.json` has no field for. Either set `canary.method` to `"none"` (canary not
  available; tell the user), or, when the host documents such a command, replace the blank
  `__FILL_ME__` marker for `commands.setEnv` in `.github/workflows/deploy-production.yml` and
  `rollback.yml` by hand, and add a line to `gaps` saying that re-running the render brings
  that blank back.
- **Mobile**: `expo-eas` for over-the-air JavaScript updates (`app.kind` `mobile-ota`); store
  builds are guided step by step from `references/hosts/mobile-stores.md` (`app.kind`
  `mobile-store`). Full store automation is not part of this version.

## 4. Plan staging

Read [staging-data.md](staging-data.md). Agree with the user how staging is deployed (a second
site, project or app on the same host, or an EAS channel) and how its data, secrets and
third-party keys are kept apart from production. Anything that cannot be separated goes in
`gaps` and is said out loud.

## 5. Write `ship-safely.json`

Create the branch first: `git switch main && git pull --ff-only && git switch -c chore/ship-safely-setup`.

Start from `${CLAUDE_SKILL_DIR}/templates/ship-safely.json` (its `_comments` explain each key; keep
them or drop them). Fill it from what you detected and what the user said:

| Key | How to fill it |
|---|---|
| `app.name`, `app.kind` | `name`: lowercase letters, digits, `-` and `_` only, starting with a letter or digit (`my-shop`, not `My Shop`): it becomes part of folder and project names. `kind` is `web`, `server`, `mobile-ota` or `mobile-store`. |
| `host` | The recipe id. |
| `packageManager` | `npm`, `pnpm`, `yarn`, `bun`, `pip`, `poetry`, `pipenv` or `uv`. |
| `commands.install` | A lockfile install: `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`, `poetry install --no-interaction`, `pip install -r requirements.txt`. |
| `commands.lint`, `commands.typecheck`, `commands.build` | Only scripts that really exist in the project (`npm run lint` only if `package.json` has a `lint` script). `null` when there is none. `commands.build` also runs in pull request checks with no secrets, and in the deploys with no app environment: if the build needs environment variables, see "Apps that need environment variables to build or start" below before adding any. |
| `commands.test` | Must write a JUnit report into `reports/junit/`. See "The test command" below. |
| `commands.start` | Serves the **built** app on the port in `$PORT` (3000 by default). Pull request checks never deploy, on any host (Vercel included): `qa` and `stress` start the app with this command on the GitHub runner and test it there, so they need no deploy secrets. Always fill it for web and server apps, for example `npm run start`, or `poetry run uvicorn app.main:app --port "$PORT"`. The app gets only `PORT` there; if it needs more to start, see "Apps that need environment variables to build or start" below. |
| `commands.deployStaging`, `deployProduction`, `rollback` | `null` for a known host (the recipe fills them); the user's commands for `generic`. |
| `urls.staging`, `urls.production` | Base URLs, no trailing path, as the user gives or confirms them. Never fill one from a guess (a site name, an example): leave it `null` so `check-filled` stays red until they confirm. `null` for mobile apps. |
| `urls.healthPath` | A path that answers 200 quickly (`/health`, `/api/health`); `/` if the app has none. Best of all, it answers JSON naming the commit it was built from, `{"commit": "<sha>"}`: see "A health endpoint that names its commit" below. |
| `canary.method` | `null` takes the recipe's default. Set `"flag"` when the host's native canary needs a plan the user does not have (Vercel Hobby), `"none"` when no method can work. Keep `steps` at `[5, 25, 100]` unless the user asks. `canary.timed` is reserved and not used in this version: leave it `false`. Every canary step is a separate run started after a yes. |
| `risk.highPaths`, `risk.mediumPaths` | Keep the defaults; add the project's own sensitive folders (for example `src/lib/billing/**`). |
| `stress` | Keep the defaults (10 virtual users, 1 minute, p95 under 800 ms, under 1% errors). |
| `verification` | `ask`, `claude` or `developer`. |
| `release.batching`, `release.tagStyle` | `false` and `semver` unless the user asks. |
| `github.visibility`, `github.plan`, `github.enforcement` | From the dry run: visibility, plan, and `protection` or `gate`. |
| `secrets` | Extra secret names the deploy commands use (generic host). Names only. End a name with `_STAGING` or `_PRODUCTION` when only one side uses it; that decides where it goes (step 7). |
| `gaps` | One plain sentence per thing that could not be set up or separated. |

### The test command

The `ci` check fails when no tests ran, so `commands.test` must leave a JUnit XML report in
`reports/junit/` (the `ci` workflow creates the folder and sets `PYTEST_ADDOPTS`,
`JEST_JUNIT_OUTPUT_DIR` and `PLAYWRIGHT_JUNIT_OUTPUT_FILE` for you):

| Runner | `commands.test` |
|---|---|
| Vitest | `npx vitest run --reporter=default --reporter=junit --outputFile.junit=reports/junit/vitest.xml` |
| node:test | `node --test --test-reporter=spec --test-reporter=junit --test-reporter-destination=stdout --test-reporter-destination=reports/junit/node.xml` |
| Bun | `bun test --reporter=junit --reporter-outfile=reports/junit/bun.xml` |
| Jest | `npx jest --ci --reporters=default --reporters=jest-junit` (add `jest-junit` as a dev dependency) |
| pytest | `pytest` (or `poetry run pytest`); the report path comes from `PYTEST_ADDOPTS` |
| Playwright (as the unit runner) | `npx playwright test --reporter=list,junit` |

Use the project's package manager to run them (`pnpm exec vitest ...`, `yarn vitest ...`). Run
the command once locally and check a `.xml` file appears in `reports/junit/`. Add `reports/` to
`.gitignore`.

The starter tests stay out of the unit test runner by their names. The smoke test is
`tests/smoke/smoke.e2e.js`: no default pattern of Vitest, Jest, Bun or `node --test` matches
`*.e2e.js`, and Playwright finds it through `tests/smoke/playwright.config.mjs` (its `testMatch` is
`*.e2e.js`), which the `qa` and staging jobs pass with `--config`. The load test
`tests/load/smoke.js` is a k6 script that no default pattern matches either. Name new smoke tests
`*.e2e.js`. If the project's runner uses its own wider pattern (for example every `.js` file under
`tests/`), exclude `tests/smoke/` and `tests/load/` there (Vitest: `test.exclude`, kept together
with `configDefaults.exclude`; Jest: `testPathIgnorePatterns`).

**An API-only server** (`app.kind` `server` with no page at `/`, which often answers 404): the
starter smoke test's "home page loads" test would fail `qa` and the staging checks from the first
pull request. In the setup PR, replace that test in `tests/smoke/smoke.e2e.js` with requests to
the endpoints that matter (Playwright's `request` fixture, as in the health path test, which
stays). The file is written once and never overwritten, so the change sticks.

If the project has **no unit tests** (`hasTests` false), the `ci` check cannot pass until it has
one. Add a runner (node:test needs nothing installed) and, with the user, at least one real test
of the app's own code: a function that formats prices, validates a form, builds a URL. Never a
test that checks nothing.

### A health endpoint that names its commit

Every health check after a deploy knows which commit should be answering: the staged commit on
staging, the released commit after a production deploy, the commit put back after a rollback
(automatic or `rollback.yml`). It passes that to `synthetic-check.mjs --expect-commit`. When the
health path answers JSON with a string `commit` field, the field must name that commit (a prefix
of 7 or more characters is enough), or the check fails and, in production, the release is rolled
back: an old release or a stale cached copy answering is caught. When there is no `commit` field,
the check passes on the status alone and prints a notice that it could not confirm which release
answered. A placeholder such as `local` or `unknown` fails the check, so leave the field out when
the app does not know its commit. A native or over-the-air canary step is checked on its status
only, because both releases answer at once.

Offer the user this in the setup PR when the app has (or can easily get) a health endpoint. The
commit has to be built into the app: the build runs in GitHub Actions on a checkout of exactly
the commit being deployed, so read it there with `git rev-parse HEAD` (for example
`COMMIT_SHA=$(git rev-parse HEAD) npm run build`, or in the bundler's config) and put it in the
bundle or in a file the health handler reads. Do not use `GITHUB_SHA`: it is the right commit on
staging, but in a production hotfix and in a rollback it names the default branch's head, not
the commit being built. A host's own variables for the deployed commit are set when the host
builds from git; most recipes upload a build made in GitHub Actions instead, so those variables
are often empty or missing there. A Docker build usually does not see `.git`: pass the commit in
as a build argument. The host notes say which variables their host sets.

### Apps that need environment variables to build or start

Pull request checks (`qa`, `stress`) build and start the app on the GitHub runner with only
`PORT` set: no deploy secrets, no `.env` file, no database. An app that needs `DATABASE_URL`, an
API key or similar to build or start fails `qa` on every pull request, the setup PR included.
Never put real secrets or real credentials in a pull request job, and never edit a workflow to get
it green. Try these in order:

1. **Make the app tolerate missing optional keys.** Payments, email, analytics and error tracking
   can usually switch themselves off when their key is missing (check for the key and skip, or a
   mock mode). This is a small code change in the setup PR, with the user's yes, and it also
   makes local development easier.
2. **Put non-secret placeholder values in the command.** Prefer `commands.start`: it runs only in
   the `qa` and `stress` checks, never in a deploy. In `ship-safely.json`, prefix it with made-up
   values that point nowhere real, for example
   `DATABASE_URL=postgres://ci:ci@localhost:5432/ci SESSION_SECRET=ci-only-not-secret npm run start`.
   They are visible in the repo, so they must never be real.

   `commands.build` is different: the same command also builds the app in the staging and
   production deploys, and those deploy jobs get no app environment either, so a placeholder in it
   is always the placeholder there too. A "use the real value if set" default does not help: there
   is no real value in the deploy job. So put a placeholder in `commands.build` only for a value
   the build reads and then throws away (for example a check that the variable exists). Never for a
   value the build copies into the built app, because the placeholder would then ship to
   production: Next.js `NEXT_PUBLIC_*` and Vite `VITE_*` variables in client code, SvelteKit
   `$env/static/private`, and `import.meta.env` read in server-side code with Vite or Astro, which
   are all fixed at build time. If the build needs one of those, use option 1 (make the build work
   without it) or option 3.
3. **A real service the app cannot run without** (usually a database): use the framework's SQLite,
   in-memory or test mode if it has one, through the same kind of placeholder (for example
   `DATABASE_URL=file:./ci.db`). If there is none, tell the user plainly: "the qa and stress checks
   cannot run until the app can start without real secrets". Record it in `gaps`, and agree with
   the user what happens to `qa` meanwhile; never switch the check off silently.

## 6. Render the files

```
node "${CLAUDE_SKILL_DIR}/scripts/render.mjs" --project . --dry-run
node "${CLAUDE_SKILL_DIR}/scripts/render.mjs" --project .
```

It writes `.github/workflows/*.yml`, `.github/ship-safely/*.mjs` (the release gate and helper
scripts), `.github/dependabot.yml` (only if there is none), `RELEASING.md`, and the starter tests
`tests/smoke/smoke.e2e.js`, `tests/smoke/playwright.config.mjs` and `tests/load/smoke.js` when they
are missing. It never overwrites
an existing `dependabot.yml` or test file; those are listed under `skipped`. Rendering again
replaces `.github/workflows/*`, which undoes the action updates Dependabot merged there: to keep
them, update the ship-safely skill first, then render again. It prints JSON with
`written`, `unfilled` and `skipped`.

Every name in `unfilled` is a blank, written into the files as a `__FILL_ME__` marker followed by
the key. Each workflow's first step (`check-filled`) fails while any marker remains in `.github/`
or `RELEASING.md`, so a half-set-up pipeline never looks green. Fill each blank in
`ship-safely.json` and render again, until `unfilled` is empty (the generic `commands.setEnv`
case is in step 3). Do not hand-edit the generated workflows otherwise: the next render replaces
them.

Feature-flag canary (`canary.method` `flag`): copy `${CLAUDE_SKILL_DIR}/templates/flags/rollout.mjs`
into the app's source (for example `src/lib/rollout.mjs`) in the same PR, so later changes can be
wrapped in a flag. How to use it: [risk-check.md](risk-check.md).

Commit (`chore: set up ship-safely releases`), push, and open the PR:
`gh pr create --base main --title "Set up safe releases" --body-file <file>`, with a body that
lists what was added, the secrets to add (every name step 7.5 lists, the app's own settings
included; if the code does not show which names it reads, ask the user now, never "to be listed
later"), and the gaps, including any build-time setting that cannot reach the build.

## 7. Before the setup PR merges

Merging it starts the first staging deploy, so these come first. Give the user click-by-click
steps and wait for each "done".

1. **Checks green.** Watch `gh pr checks <number> --watch`. Fix failures on the branch.
2. **Staging exists** on the host (second site, project or app), with its own data (step 4).
3. **Production runs `main`; then turn off the host's automatic production deploys.** The
   first release (step 9) records the commit production runs now, so first find out which one
   that is: ask the user to open the host's deploy history (the production deployment's commit)
   and compare it with `main`.
   - **Same app code as `main`** (the setup PR changes only release tooling): go on.
   - **An older commit, or nobody knows which.** Releasing from `main` as it is would treat the
     changes production never had as already released, and the gate has no way to release them
     afterwards: a release needs every pull request since the last release to have passed `ci`,
     `security` (and `qa`, `stress` for web apps) on its own head commit and to carry a
     `staging-verified` label. Pull requests merged before setup never ran those checks, and
     commits pushed straight to `main` have no pull request at all. With no release, the gate
     reads the whole history (and refuses outright past 100 commits), with the same rules.
     Explain this. The one path: production must run `main` first. The user deploys `main`
     with the host's own deploy, as it worked before setup, now, before automatic deploys are
     turned off below. Claude does not run that deploy. Until the deploy history shows `main`'s
     app code, add a line to `gaps` and do not ship.

   Then turn off the host's automatic production deploys, so only the workflows deploy. The
   recipe's `autoDeploy.howToDisable` (in `${CLAUDE_SKILL_DIR}/recipes/<id>.json`) and the host
   file say how. The host's own pull request previews may stay on; the checks do not use them.
4. **Protection**, with a yes: run the dry run again, explain each note it prints in plain words
   (what is enforced, what is not, how to undo it: Settings, Rules, Rulesets, or Settings,
   Branches, or Settings, Environments), then
   `node "${CLAUDE_SKILL_DIR}/scripts/apply-protection.mjs" --apply`. It creates the
   `staging-verified` label, and, where the plan allows, the rules on `main`, the
   `ship-safely hotfix` rule, the `ship-safely release tags` rule (only admins and GitHub Actions
   workflows may create, move or delete `v*` release tags and `rolled-back/*` markers), and two
   environments: `staging` and `production` (with you as the required reviewer where the plan
   allows). `production` only accepts the default branch: `deploy-production.yml` and
   `rollback.yml` always run there, and a hotfix is released by its commit. `staging` also
   accepts `hotfix/*`, because a hotfix is staged by a hand run on its branch.
   The automatic rollback after a failed production deploy runs inside the same, already approved
   production job, so it needs no environment of its own. What each plan gets:
   [github-plan-limits.md](github-plan-limits.md).
5. **Secrets.** List the names: the recipe's `secrets` (in
   `${CLAUDE_SKILL_DIR}/recipes/<id>.json`) plus `ship-safely.json` `secrets`, plus the app's own
   settings (a database URL and keys, `VITE_*` or `NEXT_PUBLIC_*` values), each for staging and
   for production, with where it goes. A value read at build time must reach the build, which most
   recipes run in GitHub Actions, not on the host: check [staging-data.md](staging-data.md),
   "Settings baked in at build time", before saying the host's settings are enough. The user adds
   the values; you never see or type them. The host file says where to find each value and lists each
   name with its environments. Where a name goes follows from its ending:
   - `*_STAGING` goes in `staging` only;
   - `*_PRODUCTION` goes in `production` only;
   - any other name (a shared token or account id) goes in both.

   For example, Netlify: `NETLIFY_AUTH_TOKEN` in both, `NETLIFY_SITE_ID_STAGING` in `staging`,
   `NETLIFY_SITE_ID_PRODUCTION` in `production`. Production credentials never go in `staging`.
   - Plans with environments (public repos, and private repos on Pro, Team or Enterprise): on
     github.com, the repo, Settings, Environments, pick the environment, Add environment secret.
     Or the user runs `gh secret set NAME --env ENVIRONMENT` once per environment and pastes the
     value when it asks. Environment secrets are only given to jobs that run in that environment
     from an allowed branch: production from the default branch only, staging from the default
     branch or a `hotfix/` branch.
   - Private repos on GitHub Free: there are no environments, so every deploy secret is a
     **repository** secret (Settings, Secrets and variables, Actions, New repository secret, or
     `gh secret set NAME`). There is no approval step before production either; the release gate
     inside the pipeline is the check.

   Pull request checks (`ci`, `qa`, `stress`, `security`) use no deploy secrets, so step 7.1 can
   go green before any secret exists.
6. **Say who can reach production secrets.** Tell the user plainly, then let them decide who
   keeps write access:
   - Private repo on GitHub Free: every deploy secret is a repository secret, so anyone with write
     access can push **any branch** with a changed workflow and read the production secrets.
   - Private repo on GitHub Pro: production secrets only reach the default branch. Pro cannot
     restrict who creates `hotfix/*` branches, so anyone with write access can push a `hotfix/`
     branch with a changed workflow and reach the staging secrets.
   - Public repos, Team and Enterprise: only admins can create `hotfix/*` branches, so a writer
     cannot reach the staging secrets that way.
   - Every plan with protection: a pull request needs no approval, so any single writer can merge
     a change to a workflow into `main` and then reach production secrets. A job named like a
     required check (`ci`) in another workflow file also satisfies GitHub's own required checks;
     the release gate only counts the real workflow file and warns when a release changes
     workflows, but GitHub's rules cannot tell them apart. Once anyone else has write access,
     recommend at least 1 required approval on `main` and a CODEOWNERS entry for `.github/`
     (`/.github/ @<owner>`) with "Require review from Code Owners" turned on. The dry run says so
     first when it sees more than one person with access.

   On Free and Pro: give write access only to people trusted with production.

## 8. Merge and check

1. With a yes: `gh pr merge <number> --squash --delete-branch`.
2. The merge runs `deploy-staging.yml`. Watch it: `gh run list --workflow deploy-staging.yml --branch main --event push --limit 3 --json databaseId,headSha,status`,
   take the run whose `headSha` is the merge commit (`gh pr view <number> --json mergeCommit --jq .mergeCommit.oid`),
   then `gh run watch <run-id> --exit-status`. If it fails, read `gh run view <run-id> --log-failed`
   and explain.
3. Ask the user to confirm in the host's dashboard that the merge did **not** deploy production
   on its own. If it did, auto-deploy is still on: go back to step 7.3.

## 9. Baseline release

The release gate checks everything between the last release and the commit being released, and
rollback needs a release to go back to. So the commit production runs now becomes the first
release before the first real change ships. The workflows only trust a Release that
`deploy-production.yml` published itself (on `main`, for exactly that tag and commit), so the
baseline comes from it too: its `baseline` mode deploys nothing, tags the head of `main` and
publishes the Release. It skips the release gate, so it is a one-time step with three locks: a
repository admin must start it (a re-run is refused, as for every production run), the repository must have no `v*` release tag,
no `rolled-back/*` marker and no GitHub Release at all (drafts included), and its tagging job
runs in the `production` environment, so it waits for the production reviewer wherever the plan
has one.

1. **Nothing released yet.** `git tag --list "v[0-9]*" "rolled-back/*"` and
   `gh release list --limit 5` must both print nothing. If the repo already has release tags or
   Releases from before ship-safely, the baseline refuses: ship-safely cannot tell an old tag
   from a forged one. Tell the user; deleting them is their decision (an admin's), made knowingly.
2. Check again that production runs `main`'s app code (step 7.3): ask the user to look at the
   host's deploy history once more. The setup PR changed only release tooling, so the production
   commit and `main` should differ only in `.github/`, `RELEASING.md`, `ship-safely.json`
   and the starter tests. If anything else differs, stop: go back to step 7.3.
3. With a yes, and signed in to GitHub as a repository admin
   (`gh api repos/{owner}/{repo} --jq .permissions.admin` says `true`):
   ```
   gh workflow run deploy-production.yml --ref main -f mode=baseline -f rollout=full
   ```
   The tag is `v0.1.0` (today's date with `release.tagStyle` `date`); add
   `-f version=1.0.0` to choose another. Find the run you started:
   `gh run list --workflow deploy-production.yml --event workflow_dispatch --limit 3 --json databaseId,createdAt,displayTitle`
   (the one created after the command), then `gh run watch <run-id> --exit-status`. The gate job
   says "Nothing is deployed"; where the plan has a production reviewer, the user approves the
   `baseline` job (Actions, the run, Review deployments), which then publishes the Release.

**If the baseline is refused** because a tag, marker or Release exists, read the reason to the
user. On a repository where ship-safely has been set up before, or where releases were deleted, a
refusal is a signal to find out who deleted what and why (the repository's audit log, or the
Releases page), not something to work around: never delete tags or Releases to get past it.

A Release made by hand (`gh release create`, or the Releases page) is never trusted, whoever makes
it: anyone whose workflow change runs can make one too.

From now on `deploy-production.yml` tags every release itself.

## 10. Hand over

Tell the user, in a few lines: setup is done, how to ship the next change ("just ask me to ship
it"), where `RELEASING.md` is, what GitHub enforces on their plan, and the gaps that remain.
