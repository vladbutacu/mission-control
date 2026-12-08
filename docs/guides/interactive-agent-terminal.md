---
title: Interactive agent terminal
description: How interactive terminals, headless turns and ACP sessions appear in a ticket.
order: 1
---

# Interactive agent terminal

Mission Control runs human-facing steps and machine-facing steps in different ways, on purpose.

## How steps run

| Step kind | Mode | What you get |
| --- | --- | --- |
| Plan, conversation or implementation with a supported terminal agent | Interactive | A real PTY and agent TUI in the ticket (xterm in the UI). The harness prompt, model, effort, and plan or execute mode match what a headless run would use. **Done** advances the step. **Block** stops it. Quitting the CLI alone does not finish the workflow. |
| Review, checks remediation, classify | Headless | A non-interactive CLI invocation streams output into the run log. |
| Eligible turns with ACP agents | ACP | Replies and activity stream into the ticket through the Agent Client Protocol. |

## When to use the terminal

- Planning and implementation benefit from the real TUI. You can answer questions, steer mid-turn, and watch the agent work as you would in a terminal.
- Review and automation should not wait for a person at a TUI. Headless runs keep the pipeline moving.

The harness starts the interactive session, one per turn. The UI attaches to that session and does not start a second one.

## Turn interactive mode off

Set `HARNESS_INTERACTIVE=0` to run otherwise interactive steps without a terminal, for example in a constrained environment. See [Configuration](../reference/configuration.md#environment-variables).
