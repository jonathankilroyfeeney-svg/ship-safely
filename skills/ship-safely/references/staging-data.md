# Staging: separate data, secrets and keys

Staging is only worth having if it is separate. A "staging" site that uses the production
database, real payment keys or the real email account can charge real cards, email real
customers or delete real data while you test, and it gives false confidence. So setup does not
call it staging until four things are separate, or it records the gap loudly.

## The four separations

| What | Separate means | Typical way |
|---|---|---|
| Hosting | Staging is its own site, project, app or channel | A second site or project on the same host, named like `example-app-staging` (the host file says how); an EAS channel `staging` for mobile updates |
| Data | Staging reads and writes its own database and file storage | A second database project (see below), its own storage bucket |
| Secrets | Staging has its own settings and passwords | The host's environment variables on the staging site, set to staging values |
| Third-party keys | Outside services run in test mode or a separate account | Payments in the provider's test mode with test keys; email to a sandbox or test inbox; a separate OAuth app or redirect URL for sign-in; analytics off or a separate property; webhooks pointing at staging |

Claude lists the setting names that staging needs and where to set them; the user puts in the
values. Never ask for or handle the values.

## The database

`detect-stack.mjs` reports `database.kind` and whether there are migrations.

- `supabase`: a second Supabase project for staging, with the same migrations applied, and the
  staging site's Supabase URL and keys pointing at it. Check Supabase's current plan limits with
  the user.
- `prisma`, `drizzle`, `postgres`: a second database with its own user and password (a
  separate database on a managed host is best; at least a separate database, never the same
  one), and the staging site's database URL pointing at it. Run the migrations on it.
- `firebase`: a second Firebase project.
- Anything else: ask how the app stores data and find the equivalent.

Fill staging with test data and test accounts (a seed script is ideal). Do not copy production
data into staging: it holds real people's personal data. If the user insists a copy is needed,
it must be anonymised first, and that is their decision.

The workflows do not run migrations. For a change with a migration, agree with the user how it is
applied: on staging's database before the staging check, and on production's database before the
first production step. Wait for their "done" each time; never start the release on a heads-up. For
canary releases they must be backward compatible ([risk-check.md](risk-check.md)).

## Settings baked in at build time

Some settings are built into the app's files (for example variables starting with `VITE_` or
`NEXT_PUBLIC_`). Staging's build must use staging's values. Check how the host recipe builds
(`references/hosts/<host>.md`): some recipes pull each project's own settings before building
(Vercel), others build in GitHub Actions or on the host. If the staging and production builds
cannot get different values, that is a gap: record it.

## Check that it really is separate

After setup, prove it on staging before the first real change:

- create a test account on staging and confirm it does not appear in production's database;
- if the app takes payments, make a test payment on staging and confirm it shows only in the
  provider's test mode;
- if the app sends email, trigger one on staging and confirm where it went.

## Who signs off staging

The `staging-verified` label is the sign-off. Anyone who can add labels to a pull request can add
it, and there is no list of approvers: a solo developer signs off their own work. The release gate
only accepts the label when it was added after the latest staging deploy of the released commit
finished, and it prints who added it in the run log. Tell the user this once during setup; on a
team, agree who signs off before relying on it.

## Recording a gap

When something cannot be separated now (the user does not want a second database yet, or a
service has no test mode):

1. Tell the user plainly what can go wrong: "Staging uses your production database, so testing
   there changes real data. A test signup creates a real account."
2. Add one sentence per gap to `gaps` in `ship-safely.json`, for example
   `"Staging uses the production database: tests on staging change real data."` The setup PR
   body lists the gaps, and `RELEASING.md` shows them.
3. Until it is fixed, call it "the staging copy, which shares your production database", not
   just "staging", and keep staging checks read-only where the gap matters: no test signups,
   payments, deletions or emails there. Say so in every verification plan.
4. Load tests hit staging, so with a shared database they also load production's database.
   During setup (before protection is applied and before the first release), offer to set
   `stress.enabled` to `false`, and say what that loses. Turning it off later takes three steps
   in this order (see "Turning stress off later" below).
5. When the gap is fixed, remove its line from `gaps` (in a `chore/` PR) and tell the user.

## Turning stress off later

The release gate requires every check that the config at the released commit OR the config at the
live release tag requires. While the live release has `stress.enabled` true, `stress` stays
required, even for a PR that switches it off. And re-rendering with `stress.enabled` false turns
`stress.yml` into a copy that never runs on pull requests, so a PR that both switches it off and
re-renders could never be released. GitHub's required checks (where the plan has them) also still
list `stress`. So, in this order, each step with a yes:

1. **Switch it off in the config only.** A `chore/` PR that changes nothing but
   `"enabled": false` under `stress` in `ship-safely.json`. Do NOT render: the existing
   `stress.yml` still runs on this PR and must pass, and the staging deploy still runs the load
   test once. Merge, check staging, sign off and release it as usual, so it gets a release tag.
2. **Update GitHub's required checks**, on plans with protection, from an up-to-date `main`:
   `node "${CLAUDE_SKILL_DIR}/scripts/apply-protection.mjs"` (the dry run; check `stress` is no
   longer listed), then the same with `--apply`. Skip this on private GitHub Free (gate only).
3. **Re-render.** A second `chore/` PR from `main`: `render.mjs --project .`, which makes
   `stress.yml` the switched-off copy and drops the load test from the staging deploy. Its
   release needs no `stress` check: neither the config at that commit nor the config at the live
   tag (step 1) asks for one.

Do not skip ahead: step 3 released before step 1 is tagged (or together with it, in batch mode) is
refused, because the live tag still requires `stress` and the re-rendered PR never ran it.
Turning stress back on is a single PR (config plus render): its own `stress` check runs on that PR
and the stricter rule applies at once. Then run `apply-protection.mjs` again (dry run, then `--apply`)
so GitHub requires `stress` too.
