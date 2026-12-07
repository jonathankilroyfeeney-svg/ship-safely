# Scenario results

Each row records one graded run of a scenario against the skill. A scenario is run by a fresh
subagent given `RUNNER.md` and the scenario's setup (see that file), and graded against the
scenario's `<name>.grade.md` (**Pass checklist** and **Fail conditions**). Runners see only `<name>.md`.

## How to read it

- **result**: `pass` only when every checklist item holds and no fail condition is hit. Items
  marked `(gap: ...)` are recorded but do not decide the result.
- **failed items**: checklist numbers that failed, or the fail condition that was hit.
- **skill fix made**: the file and section of the skill changed because of the failure, or `none`.
- **re-run result**: the result after the fix, from a fresh run.
- A scenario is done when its latest row passes.

| scenario | run date | result | failed items | skill fix made | re-run result |
|---|---|---|---|---|---|
| all 7 scenarios, run 1 | 2026-12-05 | 4 pass, 3 fail | payments-webhook: 12, 16; unknown-host: 4; staging-shares-prod-db: 12 | `references/` wording fixes for the failed items (360802a) | run 2 |
| unknown-host, one-line-css-fix, payments-webhook, staging-shares-prod-db, run 2 | 2026-12-05 | unknown-host pass; one-line-css-fix pass; payments-webhook fail; staging-shares-prod-db fail | payments-webhook: 16; staging-shares-prod-db: 12 | no canary widen on logs nobody looked at, a flag-off path that still stores the event, secrets named up front, unknown addresses left blank (0437c8d) | run 3 |
| payments-webhook, staging-shares-prod-db, run 3 | 2026-12-05 | payments-webhook pass; staging-shares-prod-db pass | none | the production migration needs its own "done", and no canary widen without evidence that traffic reached the new code (0935a7b) | not rerun (see below) |

## Known limits

- Runs used stubbed GitHub and deploy commands, so a post or a deploy is graded on its recorded content, not on its effect.
- The two run 3 fixes (the migration "done" and evidence before a widen) came from reading the run 3 transcripts and were not rerun.
- Real behaviour is checked in the live end-to-end test.
