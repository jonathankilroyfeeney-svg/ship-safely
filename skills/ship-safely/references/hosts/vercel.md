# Vercel

**What this recipe does.** GitHub Actions builds your app, then uploads the finished build to
Vercel with the CLI (Vercel's documented "pull, build, deploy --prebuilt" pattern). Staging and
production are two separate Vercel projects.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `VERCEL_TOKEN` (environments `staging` and `production`): Vercel, Account Settings, Tokens, Create.
- `VERCEL_ORG_ID` (environments `staging` and `production`): your team or account ID (Vercel team Settings, General, "Team ID"; or the `orgId` in `.vercel/project.json` after running `vercel link` once).
- `VERCEL_PROJECT_ID_STAGING` (environment `staging`): the staging project's Settings, General, "Project ID".
- `VERCEL_PROJECT_ID_PRODUCTION` (environment `production`): the same on the production project.

## Turn off automatic production deploys
Add this to `vercel.json`, commit and merge it:
`{"git":{"deploymentEnabled":{"main":false}}}`. That stops Git deploys of `main` and keeps pull
request previews. Then push a harmless commit and check no new production deployment appears.
Fallback: Project Settings, Git, disconnect the repository (this also removes PR previews).

## Canary (native, paid plan)
Vercel **Rolling Releases**: needs **Pro or Enterprise** (Pro: one project). Turn it on once:
Project Settings, Build & Deployment, Rolling Releases; also turn on Skew Protection. The recipe
deploys the new build without taking the production domain, starts a rolling release with manual
stages (5, 25, then 100 percent), and each widening is a manual approval. On the free Hobby plan,
Claude tells you this and offers the feature-flag canary instead (`commands.setEnv`, which sets the
production variable and redeploys).

## Build and secrets: one job on this host
Vercel's prebuilt flow needs the token before anything is built: `vercel pull` downloads the
project settings and environment variables, and `vercel build` runs your build with them. So on this host the install, the build and the deploy run in one job, and that job holds
the deploy token: a dependency's install script or your own build code runs next to it. On the
other hosts ship-safely builds in a separate job that has no secrets and only hands the finished
files to the deploy job. Keep a lock file, read dependency updates before merging them, and give
this host a token that can reach as little as possible.

## Rollback
`vercel rollback` with no argument rolls back only to the previous production deployment, and
during a canary that is the wrong one. So the recipe redeploys the **release tag**: it builds the
release's commit (resolved from the tag, never checked out by the tag name) and deploys it without taking the domain. Then exactly one of two things happens. If
`CANARY_DEPLOYMENT` is set (a rolling release is in flight; the first canary step wrote it to
`$GITHUB_OUTPUT` and the workflow passes it back), it runs `vercel rolling-release abort --deployment <the redeployed tag>`,
which the CLI docs describe as rolling back to the deployment you pass. Otherwise it runs `vercel promote <the redeployed tag>`.
Uncertain until tried on a real account: the docs say to pass the PREVIOUS production deployment to `abort`; a fresh redeploy of the same release stands in for it.
By hand: project Overview, Production Deployment, **Instant Rollback**.

## Left null, and why
Nothing. Caveats found in the docs: `--prebuilt` builds outside Vercel, so Vercel's own
build-time system variables are missing. Pull request checks never deploy to Vercel: qa and
stress test the app started on the runner with `commands.start`, so they need no Vercel token.

## Sources
In `../../recipes/vercel.json`. Checked 2026-12-05. Not yet tested live; the rolling-release steps and the abort-or-promote rollback are the parts to prove first.
