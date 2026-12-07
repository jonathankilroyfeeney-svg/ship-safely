# Plain English

One-line explanations for people new to this. Use them the first time a word comes up, in your
own words if that fits better. Do not lecture; one line, then carry on.

| Word | One line for a beginner |
|---|---|
| Repository (repo) | The project's folder on GitHub, with the full history of every change. |
| Commit | A saved snapshot of the code with a short note saying what changed. |
| Branch | A separate copy of the code where one change is made, so it cannot break the main version while you work on it. |
| `main` | The main branch: the version everything else starts from and returns to. |
| Pull request (PR) | A request to add a branch's change into `main`; it shows the change and runs the checks before anything is merged. |
| Check | An automatic test GitHub runs on every pull request; a red check means something is wrong and the change should not go in yet. |
| CI | The check that installs the app, runs its tests and builds it, to catch mistakes early. |
| Test | A small program that uses part of the app and confirms it does what it should. |
| "No tests ran" | The check found nothing to test, so a green result would prove nothing; it is treated as a failure. |
| Merge | Adding the pull request's change into `main`. |
| Revert | A new change that undoes an earlier one, without deleting history. |
| Staging | A private copy of the live app, with its own data, where a change is tried before real users see it. |
| Production | The live app your real users use. |
| Deploy | Putting a version of the app onto a server (staging or production) so it runs there. |
| Sign-off | Saying "I checked it on staging and it works"; here it is the `staging-verified` label on the pull request. |
| Release | A version that went to production, with a number like `v1.4.0` so you can always say which version is live. |
| Full rollout | Every user gets the new version at once. |
| Canary | Only a few users get the new version first (for example 5%), then more, so a problem affects few people and is easy to stop. |
| Feature flag | A switch in the code that turns a new feature on for some or all users, without deploying again. |
| Rollback | Putting the previous working version back on production, fast, when the new one is broken. |
| Hotfix | An urgent, small fix for a broken production app, made from the live version and released on its own. |
| Secret | A password or key the app or the deploy needs; it is stored in GitHub or the host's settings, never in the code. |
| Health check | A quick automatic visit to the app after a deploy to confirm it answers. |
| Load test (stress test) | A short test where many pretend users visit staging at once, to catch a change that makes the app slow. |
| Migration | A script that changes the database's structure, for example adding a column. |
| Release gate | A step in the production workflow that refuses to deploy anything that was not checked and signed off. |
| GitHub Actions | GitHub's robot that runs the checks and the deploys. |
| Workflow | One of the instruction files (in `.github/workflows/`) that tell GitHub Actions what to do. |
