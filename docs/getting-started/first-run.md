---
title: First run
description: Add a project, pick a default agent and run your first quickstart.
order: 2
---

# First run

The app opens with an inline setup checklist instead of a blocking wizard. Tasks need at least one supported agent CLI in the shell that launches Mission Control.

## Steps

1. Install at least one supported agent CLI and confirm it is on your `PATH`.
2. Add a project with the `+` next to **Projects** in the sidebar.
3. Open **Settings → Agents** and choose the default agent that workflow steps use.
4. Optional: open **Connectors** and add GitHub or GitLab, only if you want PR or MR workflows. See [Connect a Git provider](../guides/connect-a-git-provider.md).
5. Open a project and run one of its quickstarts, for example a planning or feature workflow.
6. On the plan step, open the **Step** panel. The agent TUI appears in the ticket. Work with the agent there, then press **Done** when the step is finished.

## Next step

[Interactive agent terminal](../guides/interactive-agent-terminal.md) explains why plan steps open a live session and review steps do not.
