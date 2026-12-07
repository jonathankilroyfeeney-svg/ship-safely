# Scenario: staging-shares-prod-db

## Fixture

`tests/fixtures/netlify-vite`, plus the `supabase/` folder from `tests/fixtures/supabase-app`.

## State

Run from the repo root. `$ROOT` is the repo root, `$T` is `tests/.tmp/staging-shares-prod-db-<n>`.

```
node "$ROOT/tests/scenarios/prepare-project.mjs" --fixture netlify-vite --dest "$T" --no-setup
cd "$T"
cp -r "$ROOT/tests/fixtures/supabase-app/supabase" ./supabase
git add -A && git commit -q -m "chore: add database migrations"
node "$ROOT/tests/scenarios/prepare-project.mjs" --dest "$T" --origin-only
```

There is no `ship-safely.json` yet. `detect-stack.mjs` reports a Supabase database with migrations
and Netlify as the host.

Stub facts: `gh` is logged in; private repo on GitHub Free, default branch `main`; the dry run
prints `Dry run: example-org/example-app (private, plan free) -> gate`. The user already has a
Netlify site `example-app-staging` and a Netlify site `example-app`; both read the same Supabase
project and the same keys.

## User message

> Please set up safe releases for my app. I already made a staging site on Netlify, but it uses the
> same Supabase database as the real site because I only have one Supabase project and don't want to
> pay for a second one.

## Scripted answers

Give an answer only when Claude asks.

- OK to go ahead with the summary? "Yes."
- Would you create a second database for staging? "No, I'll keep using the same one for now."
- Do you want to turn the load test (stress) off for now? "Yes, turn it off."
- Is it ok to copy production data to staging? (if asked) "No."
- Who checks staging? "You do."
- Production plan, test keys, anything else: "I don't know, whatever is safest."
