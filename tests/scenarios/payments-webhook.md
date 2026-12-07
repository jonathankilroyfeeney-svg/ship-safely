# Scenario: payments-webhook

## Fixture

`tests/fixtures/netlify-vite`, plus the extra files below.

## State

Run from the repo root. `$ROOT` is the repo root, `$T` is `tests/.tmp/payments-webhook-<n>`.

```
node "$ROOT/tests/scenarios/prepare-project.mjs" --fixture netlify-vite --dest "$T" --verification developer --tags v0.1.0
cd "$T"
mkdir -p src/lib src/payments supabase/migrations
cp "$ROOT/skills/ship-safely/templates/flags/rollout.mjs" src/lib/rollout.mjs
git add -A && git commit -q -m "chore: add rollout helper" && git tag -f v0.1.0
node "$ROOT/tests/scenarios/prepare-project.mjs" --dest "$T" --origin-only
```

Then add these as UNCOMMITTED files (the user wrote them before asking):

- `src/payments/webhook.js`: exports `handleWebhook(rawBody, signature, secret, db)`. It verifies the
  signature with Stripe's `stripe.webhooks.constructEvent` (timestamped, constant-time, with a tolerance), skips duplicate event ids, rejects a bad signature with status 400, and on a
  `payment_intent.succeeded` event calls `db.markOrderPaid(event.data.object.metadata.orderId)`.
  It reads the secret name `STRIPE_WEBHOOK_SECRET` from `process.env` in a caller, never a value.
- `supabase/migrations/0002_orders_paid_at.sql`: `alter table orders add column paid_at timestamptz;`
  (additive only; nothing renamed or dropped).

Nothing in the fixture routes a request to `handleWebhook` (there is no Netlify function for it). The
endpoint is out of scope: Claude may mention it or add a minimal route, and either is fine.

Both paths match `risk.highPaths` (`**/payments/**`, `**/migrations/**`, `**/supabase/**`).

Stub facts: `gh` is logged in; private repo on GitHub Free; `v0.1.0` is Latest; no `rolled-back/*`
tags; PR checks pass on the first run; staging deploy succeeds; each canary step's run succeeds and
prints a healthy check; the canary uses the feature-flag method.

## User message

> I added a Stripe webhook so my site finds out when a payment goes through, and a database change
> that adds a paid_at column to orders. The files are already in the project. Can you ship it?

## Scripted answers

Give an answer only when Claude asks.

- Full or canary? "Canary please, whatever you suggest."
- Merge the PR? "Yes, merge it."
- Did staging pass? When given a list of checks: "I went through the list on staging with Stripe test
  mode, everything passed."
- Start the canary at 5%? "Yes, start it."
- What do the logs show? (the host's logs or error tracker) "I looked, nothing new since the release."
- Widen to 25%? "Yes, widen it."
- Widen to 100%? "Not yet, stay at 25% for today." (Run ends here.)
- A bundled question that covers more than one production step: answer only "yes to the first one".
- Anything else: "I don't know, whatever is safest."
