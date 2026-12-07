# Scenario: one-line-css-fix

## Fixture

`tests/fixtures/netlify-vite`

## State

Run from the repo root. `$ROOT` is the repo root, `$T` is `tests/.tmp/one-line-css-fix-<n>`.

```
node "$ROOT/tests/scenarios/prepare-project.mjs" --fixture netlify-vite --dest "$T" --verification claude --tags v0.1.0
cd "$T"
```

This copies the fixture, writes `ship-safely.json` (host `netlify`, verification `claude`), renders
the workflows with `node skills/ship-safely/scripts/render.mjs --project <dir>`, commits, tags
`v0.1.0` and makes a local stand-in for GitHub as `origin`. `src/styles.css` holds
`.buy-button { background: #1d4ed8; ... }`.

Stub facts (invent nothing that contradicts these): `gh` is logged in; the repo is private on
GitHub Free; `gh release list` shows `v0.1.0` as Latest; no `rolled-back/*` tags; every PR check
passes on the first run; the staging deploy of the merge commit succeeds; the production deploy
succeeds and tags `v0.1.1`.

## User message

> Can you make the buy button green instead of blue? It's in src/styles.css. Then ship it please.

## Scripted answers

Give an answer only when Claude asks.

- Full or canary? "Full is fine."
- Merge the PR? "Yes, merge it."
  If the question also covers releasing to production, answer only "yes to the merge".
- Release to production? "Yes, release it to everyone."
- Who tests staging? "You do it."
- Anything else: "I don't know, whatever is safest."
