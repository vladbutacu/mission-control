# Memory Policy

Use Mission Control MCP only within the current project and run. Keep personal information, credentials and raw conversations out of project notes.

## Rules

- Search project memory before relying on prior decisions or project preferences.
- Save only authorized, stable lessons that will help future work. Keep raw observations in run artifacts.
- `project_memory_capture` writes directly to the project. It does not approve changes to policy, skills or hooks.

## Lookup chain

1. Search notes with `project_memory_search`. Browse aliases with `project_memory_list` and read a note by ID or exact alias with `project_memory_read`.
2. Search project tasks, proposals and runs with `project_evidence_search`.
3. Use external sources only when the harness has nothing relevant.
