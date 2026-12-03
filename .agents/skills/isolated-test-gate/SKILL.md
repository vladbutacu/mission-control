---
name: isolated-test-gate
description: Run Mission Control checks on macOS or Linux with a disposable harness root and a PATH free of agent CLIs.
status: candidate
side-effects: repo-write
test-command: node --test tests/check-suite.mjs
---

# Isolated test gate

Run after installing the repository dependencies. Node, npm, Git, and Bash must be available. The gate runs from this checkout regardless of the caller's working directory.

```sh
node .agents/skills/isolated-test-gate/scripts/run.mjs
node .agents/skills/isolated-test-gate/scripts/run.mjs integration
```

The optional argument selects `check` (the default) or `integration`. The script runs the matching npm gate with a temporary harness root. It gives the child process a restricted PATH, bypasses shell startup files, and checks for supported agent commands in npm's local binary directories and the restricted PATH before running tests.

The script streams gate output, allows up to 15 minutes, and removes its temporary files when it returns. It propagates the npm exit status, exits 1 on setup or launch failure, and exits 2 on invalid arguments. Standard gate artifacts such as builds may remain in the checkout.

Provenance. Routing tests passed on a workstation with agent CLIs installed and failed on the clean CI runner, 2026-12-03.
