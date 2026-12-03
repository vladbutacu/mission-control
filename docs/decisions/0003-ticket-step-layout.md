# Ticket step layout: one signal, conversation first

- Date: 2026-12-03
- Status: accepted

## Decision

- The header says the ticket's state, whether you must act, and what to do. It has one primary action.
- A compact step row sits on top. The canvas stays only for workflows with parallel lanes.
- The conversation fills the height. The composer is pinned below it, and the thread opens on the newest message.
- Reading width is capped. A side column holds the plan, the agent and model row, and step facts.
- Changing the plan is a labelled mode, "Propose a plan change", not a checkbox.
- Labels use plain words, not version jargon.

## Why

The old screen mixed several signals and left large empty areas. The owner wanted one thing to look at first, and the width used well.

## Consequences

- Code lives in `src/ui/features/tasks/detail/workflow/panel/`. Split a file before it nears 500 lines.
- Agent, model and effort show once, in a row that opens an `EditDialog`.
- Tests: `tests/ticket-workspace.test.ts`.

## Links

- Issue #34
- PR #39 (merged)
