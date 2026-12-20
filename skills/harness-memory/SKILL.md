---
name: harness-memory
description: Search, read and save project notes through Mission Control MCP.
---

# Project Memory

Use `project_memory_search(query)` for relevant project decisions and preferences. If it misses, use `project_evidence_search(query)` to check the project tasks, runs and proposals. Use `project_memory_list(prefix)` to browse and `project_memory_read(id)` for the source note.

Record durable knowledge only when authorized. `project_memory_capture` writes directly to the current project's local memory and requires a project context. Keep project source, transcripts, credentials and one-off observations out of shared lessons.
