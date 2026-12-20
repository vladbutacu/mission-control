---
name: isolated-test-gate
description: Run Mission Control checks, integration tests or focused Vitest files on macOS or Linux with disposable state and a guarded PATH.
status: candidate
side-effects: repo-write
test-command: node --test tests/check-suite.mjs
---

# Isolated test gate

Run after installing the repository dependencies. Node, npm, Git, and Bash must be available. The gate runs from this checkout regardless of the caller's working directory.

```sh
node .agents/skills/isolated-test-gate/scripts/run.mjs
node .agents/skills/isolated-test-gate/scripts/run.mjs integration
node .agents/skills/isolated-test-gate/scripts/run.mjs focus tests/ui.test.ts
node .agents/skills/isolated-test-gate/scripts/run.mjs focus tests/ui.test.ts tests/intake.test.ts -t 'layout|intake'
```

Use `check` (default) for `npm run check` and `integration` for `npm run test:integration`. The `focus` mode runs `npm run test --` with one or more existing checkout-relative `tests/*.test.ts` or `tests/*.test.tsx` paths, including subdirectories. It accepts a single optional trailing `-t` with a Vitest name pattern. Symlinks, traversal, globs and extra flags are rejected. Focus requires at least one passing test across the selection. It checks a temporary Vitest JSON report so an unmatched name fails the run. The default Vitest configuration excludes integration tests. Run those with `integration`.

The runner starts npm with a disposable home, temporary directory and harness root. It supplies those paths, a restricted PATH, shell settings, locale and `CI=1`. npm runs offline with update checks disabled. It checks for agent CLIs, bypasses shell startup files and intercepts `security` on PATH. An attempted call fails the gate even if a descendant ignores the error. The guard records no arguments. Use trusted code only. Absolute executable paths, processes that replace PATH and direct Keychain APIs bypass this guard.

The runner streams stdout and stderr. On failure it prints the path to a private `/tmp/mission-control-gate-log-*/output.log` containing both streams and the exit status. Test output may contain sensitive data. Remove the log directory after diagnosis. The runner removes disposable state on return. Build artifacts may remain in the checkout.

The timeout is 15 minutes. The runner propagates npm’s failure status and exits 2 for invalid input. Setup errors, launch errors, interruptions, timeouts, blocked commands and failed focus validation return 1 when npm supplies no failure status.

Provenance. Routing tests passed on a workstation with agent CLIs installed and failed on the clean CI runner, 2026-12-03.
