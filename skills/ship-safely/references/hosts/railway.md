# Railway

**What this recipe does.** GitHub Actions runs `railway up --ci`, which uploads the checked-out code
and builds it on Railway. Staging and production are two **environments** of one Railway project.
A Railway project token only works in ONE environment, so each environment has its own token.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `RAILWAY_TOKEN_STAGING` (environment `staging`): Railway project, Settings, Tokens, pick the staging environment, create.
- `RAILWAY_TOKEN_PRODUCTION` (environment `production`): the same with the production environment.
- `RAILWAY_SERVICE` (environments `staging` and `production`): the service name (not secret, listed for convenience).

## Turn off automatic production deploys
For the service in each environment: Service, Settings, find the GitHub automatic-deploy trigger
and click **Disable** (the docs call this "Disable automatic deployments"). Then push a harmless
commit and check nothing deploys. PR environments (Project Settings, Environments) can stay on.

## Canary
Railway documents no percentage traffic split. Method is `flag` (no paid plan). `commands.setEnv` runs
`railway variable set NAME --stdin`, which redeploys the service by default.

## Build and secrets
The deploy job never installs or builds your project: `railway up` uploads the files and Railway
builds them. The Railway CLI's npm package downloads its own program when it is installed, so its
install script is allowed to run (it runs before the token is in the environment, in a folder
without your project files).

## Rollback
Railway's dashboard has a Rollback action (deployment, three dots), but no CLI command was found, so
the recipe redeploys the **release tag** with `railway up`. Rollback by hand: that dashboard menu
(restores the image and variables; only inside your plan's retention window).

## Left null, and why
- `canary`: none.

## Sources
In `../../recipes/railway.json`. Checked 2026-12-05. Not yet tested live.
