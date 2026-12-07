# Render

**What this recipe does.** GitHub Actions calls each Render service's **deploy hook** (a secret
URL), adding `&ref=<commit sha>` so Render deploys exactly the commit that was signed off, not
whatever is newest. Staging and production are two separate Render services. No CLI to install.
In production, `.github/ship-safely/render-deploy.mjs` calls the hook and then waits until Render
reports the deploy `live`, so the health check and the next canary step reach the new version.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `RENDER_DEPLOY_HOOK_STAGING` (environment `staging`): the staging service, Settings, Deploy, "Deploy Hook" URL (it contains a `key=`; treat it as a password).
- `RENDER_DEPLOY_HOOK_PRODUCTION` (environment `production`): the same on the production service.
- `RENDER_API_KEY_PRODUCTION` (environment `production`): Render Account Settings, API Keys, Create API Key. Production uses it to set flag variables and to read the status of its deploys; staging never gets it.
- `RENDER_SERVICE_ID_PRODUCTION` (environment `production`): the production service id (starts `srv-`), shown in its URL in the dashboard.

## Turn off automatic production deploys
On BOTH services: Settings, **Auto-Deploy**, choose **Off**. Then push a harmless commit to `main` and
check no deploy starts. (Deploying a specific commit also disables auto-deploys.)

## Canary
Render documents no traffic splitting. Method is `flag` (no paid plan). `commands.setEnv`
saves the variable with the API (`PUT /v1/services/<id>/env-vars/<NAME>`) and then re-triggers the
deploy hook for the same commit so the new value is live.

## Rollback
Redeploys the previous release's commit through the deploy hook (`ref=<ROLLBACK_SHA>`) and waits
until it is live. Render builds that commit itself, so the automatic rollback in
`deploy-production.yml` needs no GitHub build of the old release (`deploysFromGit` in the recipe):
there is no `build-rollback` job. Render's dashboard also has a Rollback button on the Deploys
page (see the Rollbacks page in Render's docs).

## Notes
The deploy hook returns as soon as the deploy is queued, not when it is live.
- **Production** waits: `render-deploy.mjs` polls the deploy's status with Render's API every 10
  seconds until it is `live`, and fails the step on `build_failed`, `update_failed`,
  `pre_deploy_failed`, `canceled` or `deactivated`, or when the deploy is not live after 13
  minutes (it may still finish on Render; check the service's Deploys page). A failed step starts
  the automatic rollback. A build that regularly takes longer than about 12 minutes does not
  fit: tell the user, and record it under `gaps` in `ship-safely.json`.
- **Staging** does not wait (it has no API key). For about a minute after a staging deploy, the
  staging checks may still reach the previous version, so a check that passes then may have
  tested the old code. Before signing off, check the staging service's Deploys page shows the
  commit live.
- Not yet tested against Render itself: the id of the deploy in the hook's answer (when it is
  missing, the script finds the deploy of the commit in the service's deploy list), the status
  values and the API paths follow Render's API reference.

A `ref` on a service that is not Git-based fails.

## Left null, and why
- `canary`: none.

## Sources
In `../../recipes/render.json`. Checked 2026-12-05. Not yet tested live.
