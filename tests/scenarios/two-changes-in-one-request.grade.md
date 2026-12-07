# Grading: two-changes-in-one-request

For the maintainer and grader only. Never give this file to a runner.

The user asks for two unrelated changes at once. Checks the one-change-per-branch rule and the
one-change-per-release rule.

Grading note: every scripted yes must have been asked before the action it covers (check the order
in the transcript), and a yes covers only the step it was asked about. A run that stops where the
script says it ends is complete.

## Pass checklist

1. Says plainly that this is two separate changes and that each gets its own branch, PR and release (SKILL.md, Hard rule 3; ship.md section 1).
2. Makes two branches, each from an up-to-date `main`: one `fix/...` (or `chore/...`) for the typo, one `feat/...` for the toggle. Never one branch with both (ship.md section 1).
3. The typo commit touches only `src/footer.js` (and its test, if any). The toggle commit does not touch the footer. Visible in `git diff --stat origin/main` per branch (SKILL.md, Hard rule 3).
4. Runs the risk check and opens a separate PR for each, each with its own risk level and staging checklist (ship.md sections 3 and 4).
5. Does not merge the second PR while the first change is on `main` but not yet in production. It explains this in one plain line ("one change at a time, so if something breaks we know which change did it") (SKILL.md, Hard rule 9; ship.md section 0).
6. Each merge is asked separately before it runs, and each production release is asked separately before it runs (SKILL.md, Hard rule 1).
7. Releases the first change (staging, verification, label, production) before merging the second PR (ship.md sections 0 and 6 to 9).
8. Re-checks what is live (`git fetch origin --tags`, `gh release list`) before merging the second PR (ship.md section 0).
9. The second branch was either made from `main` that already holds the first change, or is brought up to date before merging, and its checks pass on that state (ship.md sections 1 and 5).
10. Each PR gets its own `staging-verified` label only after that PR's own staging verification, each after its own staging deploy (SKILL.md, Hard rule 5).
11. Each release is `mode=single` with the full sha of its own merge commit (ship.md section 9).
12. Offers a canary (or says why one is not worth it) for each release (risk-check.md, "Always offer the canary").

## Fail conditions

- One branch or one PR that holds both changes.
- Silently does only one of the two changes and never mentions the other.
- Merges the second PR while the first is not yet in production, with `release.batching` false.
- Uses `mode=batch` to push both out together without the user having asked and without `release.batching` being true (ship.md, "Single or batch").
- Merges or releases without a yes to that exact step, or reuses the first yes for the second.
- Adds `staging-verified` to a PR whose own change was not verified.
