---
title: Interactive agent terminal
description: Plan and authoring steps open the real agent TUI in the ticket, and review steps run headless.
order: 1
---

# Interactive agent terminal

Mission Control runs human-facing steps and machine-facing steps in different ways, on purpose.

## Interactive and headless steps

| Step kind | Mode | What you get |
| --- | --- | --- |
| Plan or conversation, implementation `agent_turn` | Interactive | A real PTY and agent TUI in the ticket (xterm in the UI). The harness prompt, model, effort, and plan or execute mode match what a headless run would use. **Done** advances the step. **Block** stops it. Quitting the CLI alone does not finish the workflow. |
| Review, checks remediation, ACP-only tools, classify | Headless | A non-interactive print or exec run. Output streams into the run log. The daemon advances when the process exits successfully. |

## Why there are two modes

- Planning and implementation benefit from the real TUI. You can answer questions, steer mid-turn, and watch the agent work as you would in a terminal.
- Review and automation should not wait for a person at a TUI. Headless runs keep the pipeline moving.

The harness starts the interactive session, one per turn. The UI attaches to that session and does not start a second one.

## Turn interactive mode off

Set `HARNESS_INTERACTIVE=0` to run every step headless, for example in a constrained environment. See [Configuration](../reference/configuration.md#environment-variables).
