# Other host (you supply the commands)

Used when the host is not one of the supported recipes. Every command in `generic.json` is `null`:
the skill asks you for them (or finds them in your host's docs with you) and writes them into
`ship-safely.json` under `commands`.

## What the skill needs from you
- `commands.deployStaging`: deploys the current checkout to a staging site/app that is separate from production.
- `commands.deployProduction`: deploys the same checkout to production.
- `commands.rollback`: redeploys the previous release tag.
- A "set one production variable" command (optional, enables the feature-flag canary): sets one production environment variable (`$NAME`, `$VALUE`) and redeploys so it takes effect. `ship-safely.json` has no field for it (the config rejects `commands.setEnv`), so it is filled by hand in the rendered workflows, as setup.md step 3 describes.
- The names of any secrets the commands use. End a name with `_STAGING` or `_PRODUCTION` when it belongs to one side only. Claude lists the names; you add the values in GitHub, in the environments each name points to (`*_STAGING` in `staging`, `*_PRODUCTION` in `production`, anything else in both; on a private repository on GitHub Free, all as repository secrets).

Commands run on `ubuntu-latest` after checkout, install and build (see `README.md` in this folder for
the full rules and the variables available).

## Turn off automatic deploys
In your host's dashboard find the setting that deploys on every push (often "Auto-deploy",
"Continuous deployment" or "Git integration") and turn it off for production, then push a harmless
commit and check nothing went live.

## Canary
Method is `flag`: it works only once `setEnv` is filled in. Otherwise the skill says canary is not
available and recommends a full rollout with extra checks and a rollback ready.

## Sources
None (no host). `testedLive` is false.
