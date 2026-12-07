# GitHub plan limits

What `scripts/apply-protection.mjs` sets up depends on the repo's visibility and the owner's plan (the organization's plan for org-owned repos; if that cannot be read it is treated as Free).

| Plan and visibility | Rulesets / branch protection | Environments | Deployment-branch policy | Required reviewers | ship-safely uses |
|---|---|---|---|---|---|
| Public, any plan | yes | yes | yes | yes | protection |
| Private, Free | no | no | no | no | gate only, no environment calls |
| Private, Pro | classic branch protection (no rulesets) | yes | yes | no | classic protection on the default branch, environments without reviewer |
| Private, Team | yes | yes | yes | no | protection, environments without reviewer |
| Private, Enterprise | yes | yes | yes | yes | protection, production reviewer |

"gate" means the pipeline's release gate (`.github/ship-safely/release-gate.mjs` in the user's repo, copied from `templates/ci-scripts/release-gate.mjs`) is the only check. It is weaker than branch protection: someone with write access can still push to the default branch.

What gets created when allowed: a ruleset named `ship-safely` (classic protection on private Pro) on the default branch (pull request required, required checks pinned to the GitHub Actions app, no linear-history or squash-only rule so hotfixes can be merged back), a ruleset named `ship-safely release tags` where rulesets exist (only admins and GitHub Actions workflows may create, move or delete `v*` release tags and `rolled-back/*` markers), environments `staging` (limited to the default branch and `hotfix/*`) and `production` (limited to the default branch: `deploy-production.yml` and `rollback.yml` refuse to run on any other branch, and a hotfix is released by passing its commit as `hotfix_sha`), the current user as reviewer on `production` (self-review stays allowed), and the label `staging-verified`. Production deploy secrets live only in `production`: the automatic rollback after a failed deploy runs as steps of the same approved production job, and the manual `rollback.yml` also runs in `production`.

## Caveats

- Where the docs disagree with each other, the table follows the more specific page. The rulesets overview describes rulesets for Team and Enterprise, while the plans page lists protected branches for private repos on Pro. Private Pro therefore uses classic branch protection (`PUT branches/{default}/protection`: pull request required with zero approvals, required checks pinned to the GitHub Actions app, no linear history, no force pushes or deletions), never a ruleset.
- hotfix/* branches: the `staging` environment allows them, so a hotfix can be staged by a hand run. Where rulesets exist (public, Team, Enterprise) a second ruleset, `ship-safely hotfix`, lets only repository admins create or change them. On private Pro nothing can restrict them, so anyone with write access can reach the staging secrets through a hotfix/ branch; production secrets stay on the default branch. On private Free it is wider: every deploy secret is a repository secret, so anyone with write access can push any branch with a changed workflow and read them. On both, give write access only to people trusted with production.
- Release tags: the tag ruleset lists the GitHub Actions integration as a bypass, because the workflows create the tags. That bypass covers every workflow run, so a writer who changes a workflow on their own branch can still create a `v*` tag or a `rolled-back/*` marker, and a GitHub Release with it. Only reviewing workflow changes closes that. Private Pro and Free cannot protect tags at all. That is why the workflows ignore a forged tag rather than trust it: a release tag counts only when its GitHub Release was published by a successful `deploy-production.yml` run that ran a commit in the default branch's history and released exactly that tag and commit (the setup baseline comes from such a run too). Who made the Release, or where the tag sits, counts for nothing. A writer can still take a real release out of that trusted set: forge a `rolled-back/*` marker, move or delete its tag (through the GitHub Actions exception, or on any plan without tag rules), edit its Release text, or delete its `deploy-production.yml` run on the Actions page. That cannot put unreviewed code into production, but it changes what gets rolled back: `rollback.yml` with no tag and the automatic rollback aim at an older release, and while an unmerged hotfix is live, a later release from `main` passes the history check and undoes it. Deleting a `rolled-back/*` marker makes a known-bad release a rollback target again. None of this goes beyond what any writer can already do by merging a workflow change, and the protections are the same (at least 1 approval and a CODEOWNERS entry for `.github/`, below). The workflows log every tag they skip and why.
- Merges to the default branch need no approval, so on every plan any single writer can merge a workflow change and then reach production secrets. A job named like a required check in another workflow file also satisfies GitHub's required checks (they match by name and app, not by file); the release gate counts only the real workflow file. Once a repo has other writers, require at least 1 approval and add a CODEOWNERS entry for `.github/`.
- On private Free, environments cannot be configured and existing environment protection and secrets are ignored. Deploy secrets must then be repository secrets.
- GitHub documents what happens to a job that names an environment on a plan without environments only indirectly; treat `environment:` as giving no protection and no environment-scoped secrets there.

## Where deploy secrets go

The host file says where to find each value and lists each name with its environments. The rule
behind it, from the name's ending:

- `*_STAGING`: environment `staging` only.
- `*_PRODUCTION`: environment `production` only.
- Any other name (a shared token or account id): both environments.

Where they go in GitHub depends on the plan:

- **Public repos, and private repos on Pro, Team or Enterprise**: environment secrets (repo
  Settings, Environments, the environment, Add environment secret; or `gh secret set NAME --env
  ENVIRONMENT`, run by the user). Only jobs running in that environment from an allowed branch can
  read them: `production` from the default branch, `staging` from the default branch or
  `hotfix/*`. Pull request checks run in no environment and use no deploy secret.
- **Private repo on Free**: no environments, so every deploy secret is a **repository** secret
  (repo Settings, Secrets and variables, Actions, New repository secret; or `gh secret set NAME`).
  Any workflow run on any branch can read a repository secret, so anyone with write access can
  push a branch with a changed workflow and read the production secrets. There is no approval
  step before production; the release gate inside the pipeline is the enforcement.

## What to tell the user during setup

Say it once, plainly, with the dry run's notes in front of you:

- what GitHub enforces on their plan (pull request required on `main`, required checks, an
  approval before production) and what it does not;
- on private Free: `main` is not protected, so anyone with write access can push to it directly;
  the gate still refuses to release an unverified commit. And every deploy secret is a repository
  secret, so anyone with write access can push **any branch** with a changed workflow and read the
  production secrets;
- on private Pro: anyone with write access can push a `hotfix/` branch with a changed workflow
  and reach the staging secrets (production secrets stay on the default branch);
- on every plan: any single writer can merge a workflow change into `main` without an approval;
  once others have write access, require 1 approval and a CODEOWNERS entry for `.github/`;
- on Free and Pro: give write access only to people trusted with production;
- on public repos, Team and Enterprise: only admins can create `hotfix/*` branches;
- how to undo it: repo Settings, Rules, Rulesets (or Settings, Branches on private Pro), and
  Settings, Environments.

## Sources

- https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment (environments: Free only for public repos; Pro and Team for private)
- https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments (required reviewers only for public repos on Free, Pro and Team; deployment branches for private repos on Pro and Team)
- https://docs.github.com/en/get-started/learning-about-github/githubs-plans (protected branches and required pull request reviewers listed for private repos on Pro and Team)
- https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets
- https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches

Checked 2026-12-05. Re-verify before relying on it; GitHub changes plan features.
