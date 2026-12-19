## Working here

This folder is the workspace: one clone per repository of the org, `org-github` (the `Revtriever/.github` clone) among them. Paths under `.agents/...` and `AGENTS.local.md` live at its root; `docs/regras/` lives inside `revtriever-api`.

- **At session start:** read `AGENTS.local.md` (who you work with, machine limits, local rules). What it says wins for this machine; keep secrets out of output and files.
- **When entering a repository:** load `node .agents/repo-context.mjs <clone-or-worktree>`. It prints the repo's own instructions and drops the shared contract only when it is identical to this one. The skills of that repo (`verify` in `revtriever-api` and `revtriever-fe`) live in its `.claude/skills/`; the shared ones are in `.agents/skills/` here.
- **Before editing a clone:** run `node .agents/in-flight.mjs --repo <clone>` to see the worktrees, open PRs and milestones already moving there. Keep each main clone clean on `main` (`git -C <clone> pull --ff-only`), work in your own `<clone>-wt/<name>` off `origin/main` or the milestone branch, leave other sessions' worktrees alone, and remove yours after the merge.
- **After opening a PR into `main` in `revtriever-api` or `revtriever-fe`:** the automatic review starts by itself; watch it once in the background with `node .agents/pr-watch.mjs review --repo <clone> --pr <number>`. The cap is two reads: a third read is a Stop. **After a merge into `main`:** `node .agents/pr-watch.mjs merge --repo <clone> --pr <number>` follows the CI, the deploy and `prod-check`.
- **When `org-github` changes:** pull it and run `bash org-github/workspace/setup.sh` again whenever `contract/`, `workspace/` or `guard/` changed, or a shared skill was added or removed. The org's settings for these scripts are in `org-github/workspace/workspace.json`.

Merges publish by themselves: the API's `deploy prod` runs after the CI of `main`, the web app's on the push. The guard blocks a direct push to `main`, a force-push without `--force-with-lease`, local worktree wipes and shell reads of secret files, and asks before any production workflow that is not a deploy. Production diagnostics are read-only.
