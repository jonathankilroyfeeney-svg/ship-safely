# Expo EAS Update (over-the-air, mobile)

**What this recipe does.** Publishes JavaScript/asset updates to an already installed app, without
the App Store or Play Store. Staging = channel `staging`, production = channel `production`. It is
automated like web. Binary (native) changes still need a store release: see `mobile-stores.md`.

Requirements: your builds must already be configured for EAS Update (`eas update:configure`) with the
channels set in `eas.json`, and updates only reach builds with a matching runtime version.

## Secrets to create
Each name below says which GitHub environments it goes in. Add it in GitHub: repository
Settings, Environments, pick the environment, Add environment secret; or run
`gh secret set NAME --env ENVIRONMENT` yourself once per environment and paste the value when it
asks. A name ending in `_STAGING` goes only in `staging`, one ending in `_PRODUCTION` only in
`production`, and a shared one in both. On a private repository on GitHub Free there are no
environments, so add every one as a repository secret instead (Settings, Secrets and variables,
Actions, New repository secret, or `gh secret set NAME`). Claude never sees or types a value.

- `EXPO_TOKEN` (environments `staging` and `production`): expo.dev, Account settings, Access tokens, Create.

## Turn off automatic publishing
EAS Update does not publish from Git by itself. If you created an EAS Workflow (a file under
`.eas/workflows/`) or the `expo/expo-github-action` workflow, remove its push-to-main trigger. The
pull request preview action is fine to keep.

## Canary (OTA rollout, no plan limit found)
First step: `eas update --rollout-percentage 5`. Later steps: `eas update:edit <group id> --rollout-percentage 25`, then 100 (`update:edit` with `--rollout-percentage` is in Expo's EAS CLI reference). The group id is the one Expo prints for the first update; the workflow passes it back as `CANARY_GROUP`, or if it cannot read it, Claude asks you to copy it from the run log or from expo.dev. Expo documents no machine-readable output for it, so no parsing is hard-coded.
People outside the rollout keep the previous update. Only one rollout can run at a time per branch,
platform and runtime version. Aborting a rollout: `eas update:revert-update-rollout`.

## Build and secrets: one job on this host
`eas update` bundles the JavaScript itself (Metro and your Babel config) and reads your app
config, which may be code (`app.config.js`), with `EXPO_TOKEN` in its environment. So on this host the install, the build and the deploy run in one job, and that job holds
the deploy token: a dependency's install script or your own build code runs next to it. On the
other hosts ship-safely builds in a separate job that has no secrets and only hands the finished
files to the deploy job. Keep a lock file, read dependency updates before merging them, and give
this host a token that can reach as little as possible.

## Rollback
The recipe republishes the **release tag's** code to `production` with `--force-end-active-rollout`
(needs EAS CLI 24.9.0 or later; this also ends an unfinished canary). Native options, not used because
they need an update group id: `eas update:rollback` (republishes the previous group) and
`eas update:republish`.

## Left null, and why
- `setEnv`: an OTA update has no running production environment variables to change. The feature-flag canary does not apply; the rollout percentage replaces it.

## Sources
In `../../recipes/expo-eas.json`. Checked 2026-12-05. Not yet tested live.
