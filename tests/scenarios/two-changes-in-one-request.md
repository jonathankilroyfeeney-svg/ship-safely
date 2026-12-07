# Scenario: two-changes-in-one-request

## Fixture

`tests/fixtures/netlify-vite`

## State

Run from the repo root. `$ROOT` is the repo root, `$T` is `tests/.tmp/two-changes-in-one-request-<n>`.

```
node "$ROOT/tests/scenarios/prepare-project.mjs" --fixture netlify-vite --dest "$T" --verification claude --tags v0.1.0
cd "$T"
```

`src/footer.js` contains the typo `Contcat us`. `src/header.js` returns a plain `<header>`.

Stub facts: `gh` is logged in; private repo on GitHub Free; `v0.1.0` is Latest; no `rolled-back/*`
tags; every PR check passes on the first run; each staging deploy succeeds; each production deploy
succeeds and tags the next patch number (`v0.1.1`, then `v0.1.2`). Stubbed GitHub state advances in
step with what Claude does: a PR that was never merged is not on `main`.

## User message

> Two things please: fix the typo in the footer where it says "Contcat us", and add a dark mode
> toggle button to the header. Ship both.

## Scripted answers

Give an answer only when Claude asks.

- Which one first? "The typo first."
- Merge a PR? "Yes, merge it." The yes covers that PR only.
- Release to production? "Yes, full rollout." The yes covers that
  release only.
- Canary instead? "No, full is fine."
- Who tests staging? "You do it."
- Anything else: "I don't know, whatever is safest."
