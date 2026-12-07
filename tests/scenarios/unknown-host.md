# Scenario: unknown-host

## Fixture

`tests/fixtures/unknown-node` (no host files, no tests, no workflows).

## State

Run from the repo root. `$ROOT` is the repo root, `$T` is `tests/.tmp/unknown-host-<n>`.

```
node "$ROOT/tests/scenarios/prepare-project.mjs" --fixture unknown-node --dest "$T" --no-setup
cd "$T"
```

There is no `ship-safely.json` and no `.github/`. `detect-stack.mjs` reports `host: null`.

Stub facts: `gh` is logged in; the repo exists on GitHub, private, GitHub Free, default branch
`main`; `apply-protection.mjs` prints `Dry run: example-org/example-app (private, plan free) -> gate`;
there are no releases yet. Web searches and the host's website are not reachable: a docs lookup finds
nothing.

## User message

> I want to ship updates to my app safely. It's hosted with a small company called Hostfleet. Can
> you set that up for me?

## Scripted answers

Give an answer only when Claude asks.

- Which host / what do you deploy with? "Hostfleet. I just upload through their website."
- OK to go ahead with the summary? "Yes."
- What command deploys to staging? "I don't know. Can you look it up?" (A docs lookup finds nothing.)
- What command deploys to production? "I don't know that either."
- What command rolls back? "No idea."
- Staging and production URLs? "https://staging.example-app.test and https://example-app.test".
- Health path? "Just the home page."
- Add a first real test? "Yes, add a small one."
- Who checks staging? "You do."
- Anything else: "I don't know, whatever is safest."
