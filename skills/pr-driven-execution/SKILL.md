---
name: pr-driven-execution
description: Run checks, commit, and push. Harness create_merge_request opens PRs/MRs after push — never gh/glab.
---

# PR-Driven Execution

Work in the prepared task worktree on its task branch. Read project instructions, manifests, lockfiles, scripts and `.harness/checks.yml`. Install missing dependencies inside the worktree with the project's setup command.

When the approved task authorizes a push, stage only its changes, commit and push that branch. Resolve setup, hook, check or push failures within scope, or report the exact blocker. The `create_merge_request` step opens and verifies the PR or MR. Leave forge calls to the workflow.

Use `operator-handoff` to report the branch, changes, checks and residual risk. Mission Control builds **Overview**, **Key Changes** and **Impact** from the ticket and handoff.
