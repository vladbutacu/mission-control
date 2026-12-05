---
name: harness-memory
description: Search, read, and propose durable harness memory through gbrain.
---

# Harness Memory (gbrain)

Use `gbrain_search(query)` for relevant project decisions and preferences. If it misses, use `gbrain_index_search(query)` to check the wider run and proposal index. Use `gbrain_list(prefix)` to browse and `gbrain_read(slug)` for the source page.

Record durable knowledge only when authorized. `gbrain_propose` writes directly to the current project's local memory and requires a project context. Keep project source, transcripts, credentials and one-off observations out of shared lessons.
