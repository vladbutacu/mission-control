---
name: debug-prior-runs
description: Inspect past runs and audit logs when picking up a stalled task.
---

# Debug Prior Runs

On a resumed or blocked ticket, use `read_task(id)` for the operator's notes and `list_runs(taskId)` for prior attempts. Read the relevant run's `summary.md` before repeating work. Retrieve its `log.txt` or `prompt.md` through `read_run` only when the summary leaves the failure or original request unclear. Preserve the artifacts.
