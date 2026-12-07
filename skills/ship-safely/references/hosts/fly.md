# Fly.io

**What this recipe does.** GitHub Actions runs `flyctl deploy` against two separate Fly apps: one
for staging and one for production (both use your `fly.toml`; the app name is passed with `--app`).

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `FLY_API_TOKEN` (environments `staging` and `production`): in a terminal run `fly tokens create org` (an organisation token can deploy both apps). Copy everything, including the `FlyV1 ` start.
- `FLY_APP_STAGING` (environment `staging`): the staging app name (`fly apps list`). Not secret, but kept together here.
- `FLY_APP_PRODUCTION` (environment `production`): the production app name.

## Turn off automatic production deploys
Fly does not deploy from Git by itself. Only a GitHub Actions workflow does, typically
`.github/workflows/fly-deploy.yml` created by `fly launch` (unless it was run with
`--no-github-workflow`). Delete or disable that file.

## Canary
Fly has **no traffic-percentage canary**. `fly deploy --strategy canary` boots ONE new machine,
checks it is healthy, destroys it, then rolls out to the rest. That is a health check, not a
5/25/100 rollout, and you cannot pause or approve between steps, so this recipe does not count
it as a native canary. Method is `flag` (feature flag, no paid plan). The production **deploy** uses
`--strategy canary` as an extra safety check, but only works if `fly.toml` defines health checks;
remove that flag from `deployProduction` if you have none. **Rollback** deliberately uses Fly's default
rolling strategy, with no canary step, so it cannot fail halfway through an incident because of a missing check.

## Rollback
Redeploys the **release** (its commit, resolved from the tag, then `flyctl deploy`). The deploy
job never installs or builds your project: `flyctl deploy --remote-only` sends the files to
Fly's builders, so your Dockerfile runs there, not next to the token. Fly has a native
route (`flyctl deploy --image <old image> --rollback`, image from `fly releases --image`) but it
needs the old image reference, which ship-safely does not record.

## Setting a variable
`commands.setEnv` stores a Fly **secret** (`fly secrets set NAME=-`, value read from stdin) which
restarts the machines so the new value is used.

## Left null, and why
- `canary`: none (see above).

## Sources
In `../../recipes/fly.json`. Checked 2026-12-05. Not yet tested live.
