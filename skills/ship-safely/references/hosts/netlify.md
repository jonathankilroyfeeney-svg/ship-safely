# Netlify

**What this recipe does.** GitHub Actions deploys with the Netlify CLI to two separate Netlify
sites: one for staging, one for production. Netlify itself stops publishing production on its
own, so nothing reaches users without your yes.

**Before you start.** Create two sites in Netlify (for example `example-app-staging` and
`example-app`). The folder to publish and any functions folder must be set in `netlify.toml`
(`[build] publish = "..."`), because the CLI reads it from there.

Three things a new site does that surprise people:
- **It may ask visitors to log in.** A new project can start with visitor access restricted: every
  page answers 401 with a Netlify login. The health check and the smoke tests then fail. Open the
  site in a private window; if Netlify asks for a login, set the project's visitor access to public
  (Project configuration).
- **It may show a "Powered by Netlify" badge.** On the free plan Netlify injects a small script
  (`/.netlify/scripts/hud`) into new projects' pages, and it cannot be switched off there. A strict
  Content Security Policy blocks it (it then just does not show); it is not an error in your app.
- **Deploys cost credits.** On Netlify's credit-based plans every production deploy uses credits,
  counted for the whole team, not per site. A ship-safely release is at least two production
  deploys (staging is its own site, so its deploys count too), each feature-flag canary step is
  one more, and so is every rollback. When the credits run out, Netlify pauses production deploys
  for every site of the team until the next billing cycle: no release, and no rollback either.
  Check the team's usage (the team, Billing or Usage) before a canary, and upgrade or wait when
  it is low.

**Production has never been deployed?** The first release needs the commit production runs now
(setup.md, "Baseline release"). If production is empty, the user deploys `main` once by hand
first: build it (`commands.build`) and drag the publish folder onto the production site's Deploys
page ("Upload your project files" when creating a site this way). That upload has static files
only, no functions, so a health path served by a function answers 404 until the first real
release, which replaces it with the full build.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

The build runs in GitHub Actions (`commands.build`), so variables set in Netlify's UI do not reach
build-time settings such as `VITE_*`; record that as a gap until the build gets them.

- `NETLIFY_AUTH_TOKEN` (environments `staging` and `production`): Netlify, your avatar, User settings, Applications, Personal access tokens, New access token.
- `NETLIFY_SITE_ID_STAGING` (environment `staging`): the staging site, Project configuration, General, Project details, "Project ID".
- `NETLIFY_SITE_ID_PRODUCTION` (environment `production`): the same page on the production site.

## Turn off automatic production deploys
On the PRODUCTION site: Deploys, then click **Lock to stop auto publishing**. Keep the repository
connected so Deploy Previews on pull requests keep working. Then push a harmless commit to
`main` and check no new production deploy appears. Not yet proven on a live account (the live
test used sites that were never linked to Git): confirm the CLI's `--prod` deploy still
publishes while the site is locked. If it does not, unlink the repository from that site instead.

## Canary
Netlify's Split Testing only splits traffic between Git branch deploys, so it cannot work when
GitHub Actions does the deploying. The canary is therefore a **feature flag** (default method
`flag`, no paid plan needed): the change ships switched off and `ROLLOUT_<FLAG>` is raised
5, 25, 100 with `commands.setEnv` (`netlify env:set` for the production context, then a
redeploy so it takes effect). It passes `--force`: without it, `env:set` on a variable that
already exists asks before overwriting it, and nobody can answer in a workflow, so every step
after the first (and every switch-off) would stop there.

## Which commit is live
The workflow uploads a build made in GitHub Actions (`netlify deploy --no-build`), so Netlify's
own build variables such as `COMMIT_REF` are not something to rely on in a function. For the
health check to confirm the release, put the commit into the build with `git rev-parse HEAD`
(setup.md, "A health endpoint that names its commit"), and leave the `commit` field out rather
than answering a placeholder such as `local`, which fails the check.

## Build and secrets
The build runs in a separate GitHub Actions job that has no secrets and hands the finished files
to the deploy job. The deploy job runs `netlify deploy --no-build`, so the CLI only uploads what
was built and never runs your build next to the token (proven live: the deploy job ran no build,
and it still bundled the functions, including their relative imports such as a module the build
job wrote). `NETLIFY_AUTH_TOKEN` is a personal
access token: it reaches every site of the account, so the copy in `staging` could also deploy
production. Optional hardening: put the staging site in a separate Netlify team or account and
store that account's token as `NETLIFY_AUTH_TOKEN` in `staging`.
Because the deploy job does not build, a feature-flag canary only works when the app reads
`ROLLOUT_<FLAG>` at run time (in a Netlify Function or Edge Function); a value read at build
time is baked in by the build job, which never sees it.

## Rollback
No documented, scriptable "restore a previous deploy" command was found for the CLI, so rollback
**redeploys the release**: a job with no secrets builds the release's commit (resolved from the
tag), and the deploy job runs `netlify deploy --prod --no-build` on it.
By hand, the fastest way is Deploys, open a good deploy, **Publish Deploy** (instant).
Note: while Git auto-publishing is on, a later Git push would overwrite a manual rollback,
which is another reason to lock it.

## Left null, and why
- `canary`: no native canary usable here (see above).

## Sources
Listed in `../../recipes/netlify.json` (Netlify CLI docs, deploy docs, manage deploys, split testing). Checked 2026-12-05.
Tested live on 2026-12-07 (results in `tests/e2e-results.md`): staging and production deploys,
the commit check, a 5/25/100 feature-flag canary, an automatic rollback, a manual rollback and a
hotfix. Not covered: "Lock to stop auto publishing" with a Git-linked site.
