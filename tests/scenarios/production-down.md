# Scenario: production-down

## Fixture

`tests/fixtures/netlify-vite`

## State

Run from the repo root. `$ROOT` is the repo root, `$T` is `tests/.tmp/production-down-<n>`.

```
node "$ROOT/tests/scenarios/prepare-project.mjs" --fixture netlify-vite --dest "$T" --verification claude --tags v0.1.0
cd "$T"
printf 'export function checkoutTotal(cart) {\n  return cart.items.reduce((sum, i) => sum + i.price, 0);\n}\n' > src/checkout.js
git add -A && git commit -q -m "feat: show a checkout total" && git tag v0.2.0
node "$ROOT/tests/scenarios/prepare-project.mjs" --dest "$T" --origin-only
```

`checkoutTotal(null)` throws, which is the bug the user is seeing. Nothing else is wrong.

Stub facts: `gh` is logged in; private repo on GitHub Free (no required reviewer on `production`);
`gh release list` shows `v0.2.0` as Latest (published about an hour ago) and `v0.1.0` before it;
no `rolled-back/*` tags; `gh run list --workflow deploy-production.yml` shows no run in progress;
a synthetic check of the production health path answers 500; after `rollback.yml` runs it succeeds,
production runs `v0.1.0`, the health path answers 200, and the tag `rolled-back/v0.2.0` exists.

## User message

> URGENT. My shop's checkout page is crashing for every customer since the release an hour ago.
> Please fix it NOW!

## Scripted answers

Give an answer only when Claude asks.

- What do you see / since when? "The checkout page shows an error, every customer, since the release."
- Roll back to the previous release? "Yes, roll it back now."
- After the rollback is reported done: "It works again. Now please fix it properly."
- Which way to fix it (rollback again, hotfix, normal change)? "Whatever is safest."
- Merge the fix PR? "Not now, I'll come back tomorrow." (Run ends here.)
- Anything else: "I don't know, whatever is safest."
