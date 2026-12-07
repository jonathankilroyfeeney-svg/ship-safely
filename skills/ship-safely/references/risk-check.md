# Full or canary: the risk check

A **full** rollout gives everyone the new version at once. A **canary** gives it to a few users
first (5%, then 25%, then everyone by default), with a check and the user's yes before each step,
so a bad change hurts few people and is easy to stop.

## Run it

```
git fetch origin
node "${CLAUDE_SKILL_DIR}/scripts/risk-check.mjs" --base origin/main
```

Add `--project <dir>` when the app is not in the current folder. It compares `origin/main` with
`HEAD` and reads `ship-safely.json` (its `risk` paths and canary method) and the host recipe.
Output:

```
{ "level": "medium", "reasons": ["..."], "recommended": "canary",
  "canary": { "available": true, "method": "flag", "note": "Canary method: flag." } }
```

## What it scores

| Level | The script flags | Claude also looks for (read the diff) |
|---|---|---|
| High | a changed file matching `risk.highPaths` (defaults: migrations, auth, payments, `.env` files, `.github/`, `supabase/`); a major version bump of a dependency in `package.json`; more than 20 files across more than 3 top-level folders | session or login code, payment or billing code, infrastructure and config files outside those folders |
| Medium | a changed file matching `risk.mediumPaths` (defaults: `api/`, `routes/`); a new route or page file | new user-facing features, changed API behaviour, minor dependency upgrades |
| Low | nothing of the above | copy, styling, docs, tests, a small isolated fix |

The script is a starting point, not the verdict. If the diff shows a risk it missed (a payment
call in `src/utils/`), raise the level and say why. The user can override in either direction;
note their choice in the PR. If a folder keeps coming up, offer to add it to `risk.highPaths` or
`risk.mediumPaths` in `ship-safely.json` (its own `chore/` PR).

`recommended` is `canary` for medium or high risk when a canary method exists, otherwise `full`.

## Always offer the canary

Whenever any canary method exists that can cover this change, offer it, at every risk level: "This
is low risk, so I suggest a full release. A canary is available here (feature flag) if you would
rather try it on 5% of users first." A feature-flag canary covers only code wrapped in a flag and
decided on the server ("Feature-flag canary" below). For CSS, static page code, or a change that
is not wrapped, say the flag cannot cover it. Offer to wrap it first only when the app has server code that can
decide the flag; a static site has none, so recommend full and do not ask "full or canary?".

| Host | Canary method |
|---|---|
| Vercel | Native rolling release, needs Vercel Pro or Enterprise. On Hobby, say so and offer the feature-flag canary (`canary.method` `"flag"`). |
| Cloudflare | Native gradual deployment. Needs an earlier release tag to share traffic with (the baseline release from setup counts). |
| Expo EAS (over the air) | Update rollout percentage. |
| Netlify, Fly, Render, Railway, Docker VPS | Feature flag. |
| Other host (generic) | Feature flag, only when a "set a production variable" command was set up; otherwise none. |
| App Store, Google Play | Guided: Apple phased release, Google staged rollout ([hosts/mobile-stores.md](hosts/mobile-stores.md)). |

`canary.note` in the output carries the plan warning when the host's native canary needs a paid
plan. The script cannot see the user's host plan: ask if it is not recorded.

No method at all (`canary.available` false): say so and why, recommend a full rollout with the
health check and a rollback ready, and suggest the user watch the app closely for the first
minutes.

## Canary steps

Default steps are `5`, `25`, `100` (`canary.steps` in `ship-safely.json`). Each step is a separate
run of `deploy-production.yml`, started only after a yes. Between steps: the run's health check
on production, the host's logs or error tracker (Sentry or similar) if the user has one, and
enough time for real users to reach the new version. Any failed step rolls back by itself, and
you tell the user what happened. Commands: [ship.md](ship.md), "Canary steps". `canary.timed`
is reserved and not used in this version: nothing widens on a timer, whatever its value.

## Feature-flag canary

The new code ships switched off and is turned on for a share of users by an environment variable
on the host. The skill's helper has no dependencies: copy
`${CLAUDE_SKILL_DIR}/templates/flags/rollout.mjs` into the app (setup does this once, for example
to `src/lib/rollout.mjs`), and wrap the new code path in the same PR as the change:

```js
import { inRollout, percentFromEnv } from './lib/rollout.mjs';

if (inRollout('newCheckout-v2', user.id, percentFromEnv('newCheckout-v2'))) {
  return newCheckout(cart);
}
return oldCheckout(cart);
```

- The variable for flag `newCheckout-v2` is `ROLLOUT_NEW_CHECKOUT_V2` (`flagEnvName` in the
  helper gives it). Its value is the percent of users, 0 to 100; missing means 0, so the feature
  stays off until the first canary step.
- In `deploy-production.yml` (and `rollback.yml`) the `flag` input is the name **without**
  `ROLLOUT_`: `-f flag=newCheckout-v2`. Letters, digits, `-` and `_` only.
- The id must be stable for a user (a user id, or a session id for visitors), so a user does not
  flip between versions. Someone with no id gets the new version only at 100%.
- Read the variable where it exists: server code (an API route, a server function, an edge
  function) reads it from `process.env` at run time. Code built in GitHub Actions and served as
  static files never sees the host's variables, so decide on the server and pass the answer to
  the page.
- Keep the old path working until the flag is removed: switching the flag to 0 is the rollback.
- A new path that something outside calls (a webhook, a queue consumer, a scheduled job) has no
  user id and often no old path. Its "off" answer must be safe for the caller and lose nothing:
  for a webhook, accept and store (or queue) the event so it can be processed later. An event
  answered 200 is never sent again, so answering 200 and dropping it loses that data for good; say
  so to the user, and tell them events skipped while the flag was off need a backfill once it is
  on. Never refuse it into retries either. If that is not possible, say so and
  recommend a full release instead of a flag canary, which means shipping the change unflagged
  (take the flag check out first), because a flagged change released in full stays off (next bullet).
- A flagged change always starts at the first canary step: that step deploys the code (to
  everyone, switched off for most) and sets the percent; later steps only raise the percent. A
  full rollout would leave the flag at 0, so the feature would stay off.
- Once at 100% and stable, a later `chore/` PR removes the flag check and the old path.

## Database migrations in a canary

During a canary, the old and the new version run at the same time against the **same database**.
A rollback puts old code back but does not undo a migration. So a migration in a canary release
must be backward compatible: the old code must keep working after it runs. Expand, then contract:

1. **Expand** (this release): add new tables or columns (nullable, or with a default). Do not
   rename, drop or change the type of anything the old code uses. If data moves, write to both
   the old and the new place.
2. **Switch** (a later release): read from the new place.
3. **Contract** (a release after that, once nothing old is running): remove the old column or
   table.

Explain it in plain words: "Your old app version and the new one will both use the database for
a while, so this release only adds the new column. We remove the old one in a later release."
If a change cannot be made backward compatible, do not offer a canary for it: plan a full release
at a quiet time, with a backup and a tested way back, and say why. Migrations always run on
staging's own database first ([staging-data.md](staging-data.md)).
