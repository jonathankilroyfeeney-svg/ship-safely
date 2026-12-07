# Docker on your own server (SSH + Docker Compose)

**What this recipe does.** GitHub Actions builds a Docker image, pushes it to GitHub's container
registry (ghcr.io, using the built-in `GITHUB_TOKEN`), then SSHes into your server and runs
`docker compose pull` and `docker compose up -d`. Staging and production are two folders (two
Compose projects) on your server(s). Because the image is tagged with the commit, a rollback is
just running the old image again: no rebuild.

**Before you start.** The server needs Docker with the Compose plugin, and an SSH user that can run
`docker`. Your project's own Compose file (the one detected: `compose.yaml`, `compose.yml`, `docker-compose.yml` or `docker-compose.yaml`; the workflow passes its path as `SHIP_COMPOSE_FILE`, default `compose.yaml`) is copied to the server on each deploy as `compose.yaml`. Its app service must use `image: ${APP_IMAGE}` (so the commit-tagged image is what runs) and `env_file: .env`; if it does not, setup edits it with you before the first deploy. The workflow job also needs `permissions: packages: write` and must pass `GITHUB_TOKEN` into the step.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `VPS_HOST_STAGING` (environment `staging`): the staging server address, for example `203.0.113.10`.
- `VPS_HOST_PRODUCTION` (environment `production`): the production server address (may be the same machine as staging).
- `VPS_USER` (environments `staging` and `production`): the SSH login name, for example `deploy`.
- `VPS_SSH_KEY` (environments `staging` and `production`): a PRIVATE key made only for deploys (`ssh-keygen -t ed25519 -f deploy_key`), whose public half you add to the server's `~/.ssh/authorized_keys`. If staging and production are separate machines, you can use a different key in each environment under the same name.
- `VPS_KNOWN_HOSTS` (environments `staging` and `production`): output of `ssh-keyscan -H <host>` for each server (so the workflow can check it is talking to your server).
- Not needed: a registry token. `GITHUB_TOKEN` is provided; the workflow needs `packages: write` permission.

## Turn off automatic deploys
Nothing deploys to the server by itself. If a tool like Watchtower runs there, stop it
(`docker stop watchtower`), and delete any old deploy workflow or webhook.

## Canary
A single Compose stack has no traffic split. Method is `flag` (no paid plan): `commands.setEnv`
writes `ROLLOUT_<FLAG>=<percent>` into the `.env` next to the compose file and restarts the stack.
Values must be integers.

## Build and secrets
Your project's install and build run in a separate job with no secrets. The deploy job then
builds the image with `docker build`: the Dockerfile's steps run inside Docker's build
containers, which do not see the deploy secrets.

## Rollback
Pulls and starts the image tagged with the previous release's commit (`ROLLBACK_SHA`) from ghcr.io.

## Left null, and why
- `canary`: none.
- Docs note: the SSH steps use plain `ssh`/`scp` (no host-specific docs exist); the Docker and ghcr.io parts follow Docker's and GitHub's docs.

## Sources
In `../../recipes/docker-vps.json`. Checked 2026-12-05. Not yet tested live.
