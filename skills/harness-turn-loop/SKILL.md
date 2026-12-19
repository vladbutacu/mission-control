---
name: harness-turn-loop
description: Map of the per-turn loop. Loads other skills on demand instead of inlining everything.
---

# Harness Turn Loop

Read the ticket, operator notes and applicable kernel sections. Use the prepared working directory. Search relevant project memory through `project_memory_search`. Load the needed skill with `read_skill`.

| Task situation | Skill |
| --- | --- |
| Repo change | `pr-driven-execution` |
| Reviewer turn | `code-review` |
| Durable improvement | `proposal-first` |
| Out-of-scope follow-up | `tech-debt-capture` |
| Failed mechanical check | `harness-checks` |
| Readiness decision | `harness-quality` |
| Resumed or blocked task | `debug-prior-runs` |
| New reusable skill | `harness-skill-author` |
| Author handoff | `operator-handoff` |

Execute and verify in the worktree. The workflow owns merge-request creation. Use the designated tools for memory, follow-ups and proposed changes to harness content.
