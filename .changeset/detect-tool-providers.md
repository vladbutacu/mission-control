---
"@vladbutacu/mission-control": minor
---

Add GET /api/agent-config/detected, a read-only view of the provider and models each agent tool really has configured (Claude Code overrides such as Z.AI, opencode providers, Codex config, Kiro models). Saved pools that do not fit an overridden provider are no longer routed to.
