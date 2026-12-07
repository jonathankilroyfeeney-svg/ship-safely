# Cloudflare (Workers; Pages noted)

**What this recipe does.** GitHub Actions deploys a **Worker** with `wrangler`. Staging and
production are two Wrangler environments (`--env staging`, `--env production`), which Cloudflare
creates as two separate Workers (`<name>-staging`, `<name>-production`). Define both in your
`wrangler.jsonc`/`wrangler.toml` under `env`.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `CLOUDFLARE_API_TOKEN` (environments `staging` and `production`): Cloudflare dashboard, My Profile, API Tokens, Create Token, "Edit Cloudflare Workers" template.
- `CLOUDFLARE_ACCOUNT_ID` (environments `staging` and `production`): dashboard, Workers & Pages, right-hand sidebar "Account ID".

## Turn off automatic production deploys
Only matters if you connected the repository to Cloudflare. Workers: Workers & Pages, your Worker,
Settings, Builds, **Disconnect** (or change its deploy command to `npx wrangler versions upload`
so builds are saved but not made live). Pages: your project, Settings, Build, Branch control, turn
off **Enable automatic production branch deployments**. Then push a harmless commit and check nothing went live.

## Canary (native, no plan limit found)
**Gradual deployments**: wrangler sends a percentage of requests to the new Worker version and
the rest to the previous one (5, 25, 100). The docs list no paid-plan requirement. Releases are
uploaded with a tag equal to the commit, so versions can be addressed by tag. By default each
request is routed independently, so one user can see both versions; Cloudflare's "version
affinity" fixes that if needed. Production releases here use `versions upload` plus
`versions deploy` instead of `wrangler deploy`; if your Worker uses Durable Object migrations,
use plain `wrangler deploy` for those releases.

## Build and secrets: one job on this host
`wrangler deploy` and `wrangler versions upload` bundle the Worker themselves, and run the
`[build] command` from your wrangler file, with `CLOUDFLARE_API_TOKEN` in their environment. Use
an API token limited to Workers on this one account (Cloudflare's "Edit Cloudflare Workers"
template). So on this host the install, the build and the deploy run in one job, and that job holds
the deploy token: a dependency's install script or your own build code runs next to it. On the
other hosts ship-safely builds in a separate job that has no secrets and only hands the finished
files to the deploy job. Keep a lock file, read dependency updates before merging them, and give
this host a token that can reach as little as possible.

## Rollback
The recipe redeploys the release's own version by tag (`versions deploy --version-tag <sha>@100%`),
and if that version is no longer deployable it uploads the release's commit again (resolved from the tag). Cloudflare's own
`wrangler rollback [version-id]` also exists (it defaults to the version before the latest) but
needs a version id, so it is not used. Rolling back from a split deployment replaces both
versions with the chosen one. Bindings (KV, D1, R2) are not rolled back.

## Pages
Cloudflare Pages is not covered by this recipe: no gradual-deployment feature was found in the
docs, and Pages Git integration cannot be switched to direct upload later. For a Pages-only site,
the skill uses the feature-flag canary, or you can move the site to Workers static assets.

## First release after setup
The setup's baseline release was not deployed by these workflows, so no Worker version carries
its commit as a tag yet. A canary needs that tag for the share of traffic that stays on the
previous release, so the first release after setup must be `rollout=full`; canary from the
second release on. (A first canary would fail once production started to change, and the
automatic rollback would upload the previous release again: it recovers, but noisily.)

## Left null, and why
Nothing.

## Sources
In `../../recipes/cloudflare.json`. Checked 2026-12-05. Not yet tested live; `--version-tag` with two tags and the tag-based rollback are the parts to prove first.
