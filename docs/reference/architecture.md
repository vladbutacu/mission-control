---
title: Architecture
description: The source layout and the main loop that moves a ticket from intake to a PR or MR.
order: 3
---

# Architecture

Mission Control keeps its code in `src/`, its workflows in `workflows/` and its seeded policies in `kernel/`.

## Source layout

```text
src/
├── autonomy/     # Scheduled autonomy jobs and proposal generation
├── connectors/   # GitHub/GitLab connector state and operations
├── core/         # Projects, tasks, settings, agent configuration, workflows, checks, shared types
├── daemon/       # Task turn processing and workflow advancement
├── mcp/          # MCP tools exposed to agents
├── memory/       # Project notes, revision history and activity search
├── runners/      # Interactive (PTY), headless, and ACP runner implementations
├── runtime/      # Live sessions, steering and task execution
├── server/       # HTTP routes, WebSocket terminal attach, app server
├── terminal/     # PTY session manager, interactive launch, WS protocol
└── ui/           # Preact browser UI (including xterm step pane)

workflows/        # YAML workflow definitions
kernel/           # Seeded policy documents
tests/            # Unit and integration tests
```

The routes and tools are listed in the [interface reference](./interfaces.md).

## Main loop

1. A project-scoped ticket is created from intake or a quickstart.
2. The daemon resolves the workflow step and agent, then selects the interactive, headless, or ACP runner.
3. Supported terminal agents open a real TUI in a PTY for plan and authoring steps. The UI attaches over WebSocket. Headless runs stream logs, and ACP runs stream structured events.
4. **Done** or **Block** ends an interactive step. Headless and ACP turns report their outcome to the daemon, which records it in run state.
5. Checks, review, handoff and PR or MR creation advance through the workflow steps.

## Seeded policies

These documents are copied into runtime state and used by the harness and agents:

- [Operating principles](../../kernel/operating-principles.md)
- [Autonomy policy](../../kernel/autonomy-policy.md)
- [Memory policy](../../kernel/memory-policy.md)
