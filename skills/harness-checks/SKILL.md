---
name: harness-checks
description: How mechanical checks gate your push and how to recover from failures.
---

# Harness Checks

Use the resolved check plan in the step prompt. An explicit `.harness/checks.yml` sets the project gate. When absent, Mission Control can supply a generated quality gate or detected package and Makefile checks. Run the resolved commands in the task worktree and report any unavailable result. A `### Checks remediation round N` instruction identifies the next failure to resolve. Use `read_run` to inspect the failing output, fix the failure, rerun the gate, and push the same task branch when authorized. Preserve the checks. Submit a `propose_rule` ticket if the check policy itself needs a change.
