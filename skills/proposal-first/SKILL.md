---
name: proposal-first
description: Promote durable harness knowledge through proposals.
---

# Proposal First

Check current skills, kernel rules and open tickets before proposing a recurring improvement. Include the observed problem, evidence, candidate and rationale. Label an untested benefit as a hypothesis. Keep the active skill, kernel and hooks intact until the operator reviews the proposal.

| Change | Mission Control tool |
| --- | --- |
| Kernel rule | `propose_rule({targetPath, title, rationale, content})` |
| Operator-owned skill | `propose_skill({name, description, body, rationale})` |
| Hook | `propose_hook({targetPath, title, rationale, content})` |

For authorized project-local memory use `project_memory_capture({slug, title, content, type, rationale})`. It writes immediately.
