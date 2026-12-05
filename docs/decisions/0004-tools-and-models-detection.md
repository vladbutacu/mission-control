---
title: "Tools & models: show what each tool really uses"
description: Tools and models shows the provider and models each tool really uses, and hides built-in models it cannot run.
order: 4
status: accepted
date: 2026-12-03
---

# Tools & models: show what each tool really uses

Tools and models lists the provider and models that each agent tool is set up to use.

## Decision

- Tools & models shows each tool's detected provider and models. The data comes from `GET /api/agent-config/detected`.
- Secret values are never shown. Only the names of secret variables are listed.
- When an override provider replaces a tool's built-in models, those models are hidden and routing skips them.
- Saved settings are kept. Hiding is a view, not a delete.

## Why

People saw built-in models that the tool could not run, for example Anthropic models on a tool pointed at another provider.

## Consequences

- The route is `src/server/routes/agent-config-detected.ts`. It is read-only and stores nothing.
- `supersededPoolIds` in `src/core/agents/detect/superseded.ts` finds the hidden pools. Routing reads it in `src/core/agents/stage-routing.ts` and `src/core/agents/config/optimizer.ts`.
- Pools that set their own `*_BASE_URL`, or pass no `--model`, stay available.
- Tests: `tests/agent-detect.test.ts`.

## Links

- Issue #34
- PR #41 (merged)
- PR #38 (merged) shows the data in Settings
