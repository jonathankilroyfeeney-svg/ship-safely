# Host recipes: how they work

Each supported host has two files that belong together:

- `../../recipes/<id>.json`: machine-readable. The template renderer reads it to fill the
  GitHub Actions workflows. Load it with `scripts/lib/recipes.mjs` (`loadRecipe`, `listRecipes`).
- `<id>.md` (this folder): plain English. Claude reads it and explains it to the user.

Hosts: `netlify`, `vercel`, `cloudflare` (Workers; Pages is noted inside), `fly`, `render`,
`railway`, `expo-eas` (over-the-air updates), `docker-vps`, `generic` (user supplies the
commands). `mobile-stores.md` is guidance only (no recipe): App Store and Play Store releases.

Every recipe records `docsCheckedOn` (the date its commands were checked against the host's
official docs) and `sources` (the pages used). `testedLive` is `false` until a real deploy has
proven on a real account. A command is `null` when no documented way was found; the host's
`.md` says so. Never fill a `null` from memory.

## Command conventions (the contract with the template renderer)

- `buildsInDeploy` decides where the project is built. `false` (most hosts): a separate job
  with no environment and no secrets checks out the commit, runs the install and build commands,
  and hands the whole folder (without `.git`) to the deploy job as an artifact. The deploy job
  never runs project code: it unpacks that folder, refuses it if a symlink in it points outside
  it, installs the host CLI, and runs the command from that folder. `true` only where the
  host's own deploy command has to build the project with the token present (Vercel's
  `vercel pull` and `vercel build`, EAS Update's bundling, Wrangler's bundling): the deploy
  job then checks out, installs and builds itself, and the host's `.md` says so plainly.
- `deploysFromGit` is `true` only where the host builds each deploy from the git commit itself
  (Render's deploy hook with a `ref`). For the others with `buildsInDeploy` `false`,
  `deploy-production.yml` also builds the release its automatic rollback would put back, in a
  `build-rollback` job, and refuses to deploy (before production changes) when that build
  failed. A `deploysFromGit` host needs no such build, so it has no `build-rollback` job.
- Commands run in a GitHub Actions job on `ubuntu-latest`, in the folder holding the release's
  files, AFTER the project's install command and build command have run (in the build job, or
  in the same job when `buildsInDeploy` is true). `cliInstall` runs once before them, in its
  own step (it may append to `$GITHUB_PATH`).
- A command string may be several lines (a small bash script). It runs with `bash -e`.
- Secrets are exposed to the job as environment variables with exactly the names in the
  recipe's `secrets` list. The user creates them in GitHub, in the environments each name points
  to: `*_STAGING` in `staging`, `*_PRODUCTION` in `production`, a shared name in both; on a
  private repository on GitHub Free, all as repository secrets. Each host
  file lists them with their environments. Claude never sees or types a value. A deploy step
  gets only the names meant for its environment: a staging step never sees `*_PRODUCTION`, a
  production step never sees `*_STAGING`.
- Deploy secrets only ever reach the deploy jobs. Pull request checks never deploy: `qa` and
  `stress` test the app started on the runner (`commands.start`). A recipe has exactly these
  commands: `deployStaging`, `deployProduction`, `rollback`, `canary`, `setEnv`; the loader
  rejects any other key.
- Placeholders `{{dotted.path}}` may only use real config keys: `app.name`, `app.kind`, `host`,
  `packageManager`, `commands.install|lint|typecheck|test|build|start`,
  `urls.staging|production|healthPath`, `canary.method|steps`, `stress.*`,
  `release.batching|tagStyle`, `github.visibility|plan|enforcement`. Anything else a host
  needs comes from the host's own config file (netlify.toml, wrangler.jsonc, fly.toml,
  vercel.json...) or from a secret.
- Staging and production are separate sites, projects, apps or environments on the host.
- Health checks after each deploy and rollback pass the commit that should be live
  (`synthetic-check.mjs --expect-commit`); a health answer with a JSON `commit` field must name
  it. When the workflow uploads a build made in GitHub Actions, the host's own "deployed commit"
  variables are usually not set, so the app should carry its commit from the build
  (`git rev-parse HEAD`): see setup.md, "A health endpoint that names its commit".
- Runtime variables the workflow sets (a command uses only the ones it needs):

| Variable | Meaning |
|---|---|
| `DEPLOY_SHA` | full commit SHA being released (deployStaging, deployProduction, canary, setEnv) |
| `PREVIOUS_SHA` | commit SHA of the previous release (canary on Cloudflare) |
| `ROLLBACK_REF`, `ROLLBACK_SHA` | the known-good release tag and its commit SHA (rollback). The command runs in that commit's files (resolved from the tag, never checked out by the tag name), already installed and built |
| `PERCENT` | integer 1-100: traffic percentage for this canary step (canary) |
| `STEP_INDEX` | 0-based index of this step in `canary.steps` (canary) |
| `CANARY_STEPS` | the steps as a comma list, for example `5,25,100` (canary) |
| `CANARY_DEPLOYMENT` | Vercel only. Empty on the first canary step. The first step writes `canary_deployment=<url>` to `$GITHUB_OUTPUT`; the workflow passes that value back as this variable on later canary steps AND on a rollback while the canary is still running (empty otherwise) |
| `CANARY_GROUP` | EAS only. Empty on the first canary step; the update group id Expo prints for that first update, passed back by the workflow (or typed in by the user) on later steps |
| `SHIP_COMPOSE_FILE` | docker-vps only. Path of the project's own Compose file (the detected `compose.yaml`, `compose.yml`, `docker-compose.yml` or `docker-compose.yaml`). Defaults to `compose.yaml` |
| `GITHUB_TOKEN`, `GITHUB_ACTOR`, `GITHUB_REPOSITORY` | docker-vps only (to push and pull the image on ghcr.io). `GITHUB_ACTOR` and `GITHUB_REPOSITORY` exist in every job. `GITHUB_TOKEN` does NOT: the workflow step must pass it explicitly (`env: GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`) and the job needs `permissions: packages: write` (and `contents: read`) |
| `GITHUB_WORKSPACE` | the job's workspace, set in every job. A command may run one of ship-safely's own scripts from `$GITHUB_WORKSPACE/trusted/.github/ship-safely/`: the copy from this run's default-branch commit, never the release's (Render waits for its deploys this way) |
| `NAME`, `VALUE` | one production environment variable to set (setEnv). `VALUE` is an integer 0-100 for the feature-flag canary |

- A command that creates something a later step needs writes `name=value` to the file named
  by `$GITHUB_OUTPUT` (Vercel: `canary_deployment`). EAS prints the update group id in its normal output;
  Expo documents no machine-readable shape for it, so see expo-eas.md.
- `commands.canary` is ONE native canary step. Null when the host has none.
- `commands.setEnv` sets one production variable and includes any redeploy the host needs
  for it to take effect. It powers the feature-flag canary (`ROLLOUT_<FLAG>=<percent>`; a flag
  rollback sets it to 0). Null when no documented way exists.
- `commands.rollback` redeploys a previous known-good release. It uses the host's own
  "restore" only when that is documented, scriptable and needs no id we do not have;
  otherwise it redeploys the release's commit. Each `.md` says which.
- CLI installs are pinned to an exact version (checked 2026-12-05), and npm installs run with
  `--ignore-scripts` so a dependency of the CLI runs no install script in the job that holds the
  token. The Railway CLI's package downloads its program in its install script, so it keeps
  scripts on (it is installed before any secret is in the environment). Fly's CLI comes from
  its install script, pinned to an exact version.
- `canary.method` is the DEFAULT method: `native` where any plan the host sells has one,
  `ota` for over-the-air mobile updates, otherwise `flag`. If the user's plan lacks the
  native canary, Claude says so and offers the feature-flag canary (`commands.setEnv`).
