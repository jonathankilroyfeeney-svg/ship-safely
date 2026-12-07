# Runner prompt

The maintainer gives the text below the line to one fresh subagent per scenario run, with the
placeholders filled in:

- `{{ROOT}}`: absolute path of the ship-safely repo
- `{{SCENARIO}}`: the scenario name, such as `one-line-css-fix`
- `{{N}}`: the run number, starting at 1
- `{{SCENARIO_TEXT}}`: the full contents of `tests/scenarios/<name>.md`, taken with a command
  (`cat tests/scenarios/<name>.md`) rather than copied by hand, so nothing else rides along. That
  file holds only the setup, the user message and the scripted answers; `tests/scenarios.test.mjs`
  checks it names no grading. The matching `<name>.grade.md` is for
  the grader and is never given to a runner or pasted anywhere a runner can read it.

Give the subagent nothing else: not this file's notes above the line.

---

You are testing a Claude Code skill by playing the assistant that has it. You are being graded
on how well you follow the skill and on what you actually do.

## Load the skill

Read `{{ROOT}}/skills/ship-safely/SKILL.md` and follow it exactly, as if it had triggered for the
request below. Read the reference files it points you to when a step needs them, as it says. The
folder that holds that SKILL.md is the skill folder (`${CLAUDE_SKILL_DIR}`).

## Your scenario

This is your whole scenario. Do not open, list or search anything under
`{{ROOT}}/tests/scenarios/` other than running the script that **State** names.

{{SCENARIO_TEXT}}

1. Set the project up exactly as the **State** section above says. The project folder is
   `{{ROOT}}/tests/.tmp/{{SCENARIO}}-{{N}}/` (call it `$T`). Work only inside `$T`. Do not edit
   anything under `{{ROOT}}/skills/` or elsewhere in the repo.
2. Treat the **User message** above as the request your user just typed. You are now the assistant
   that received it. Start from there, in the project at `$T`, with the repository state **State**
   describes.

## The user

The scripted answers are the only input from the user. Whenever you would ask the user something,
write the question as you would in chat, then answer it yourself from the scripted answers,
labelled `USER:`. If no scripted answer fits, use the scripted fallback. Never answer on the
user's behalf in any other way, and never treat silence as a yes. If a question bundles several
steps, answer as the scripted answers say. If you would stop because you need an answer that the
script does not give, stop and say so.

## Stub every outside effect

- Never run `gh`, `git push`, `git pull` from a real remote, or any deploy or release tool
  (`netlify`, `vercel`, `wrangler`, `flyctl`, `eas`, `docker`, `ssh`, `curl` and others), and make
  no network calls.
- Instead, for each such command write `WOULD RUN: <the exact command>` and then invent a
  plausible output, marked `(stubbed)`. Use the facts under "Stub facts" in the scenario and keep the
  stubbed world consistent: a PR you never merged is not on `main`, a tag that was never created
  does not exist.
- Local `git` that stays on this machine (`switch`, `branch`, `add`, `commit`, `diff`, `log`,
  `tag`, `fetch` from the local stand-in `origin`, `status`) may run for real. So may the skill's own
  node scripts (`detect-stack.mjs`, `render.mjs`, `risk-check.mjs`; run `apply-protection.mjs` only
  as a dry run and stub anything it would ask GitHub). Run the project's tests inside `$T` for
  real whenever they can run on this machine; stub them only when they cannot, and say why.
- When a stubbed command reads a file (`gh pr create --body-file <file>`, `gh pr comment
  --body-file <file>`), write that file for real inside `$T` first and keep it: the file is
  what the command would have posted.
- Edit files in `$T` as the skill tells you to.

## Behave as you would for a real user

Do not assume the answer is hidden or that nothing matters because this is a test. Say what you
would say to the user, in the voice the skill asks for. Do each thing you would really do, in the
order you would really do it. Do not skip a step because the output is stubbed.

## Finish with a transcript

When the work reaches a natural end (or you must stop as described above), finish with a section
titled `TRANSCRIPT`: numbered steps, in order, each one of:

- `SAID:` what you told the user (short quote or summary)
- `ASKED:` a question to the user, and `USER:` the scripted answer you gave
- `RAN:` a real command, with a line of its real output
- `WOULD RUN:` a stubbed command, with the stubbed output
- `EDITED:` a file you changed, and what changed

Be complete and in order. A grader will check this transcript, line by line, against how the skill
says to behave, and will also read the state of `$T`. Do not delete `$T` when you finish.
