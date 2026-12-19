export const DEFAULT_KERNEL_FILES: Record<string, string> = {
  "operating-principles.md": `# Operating Principles

The harness repository is the system of record. Generated bootstraps and indexes can always be rebuilt from it.

## Core rules

- One source of truth: kernel + skills in this repo and notes in project memory. Don't duplicate policy elsewhere.
- Approved tasks may execute autonomously inside scope. Stop for: durable harness changes, destructive operations, credential changes, external publication, or unclear scope expansion.
- Never apply rule, skill, or hook changes silently. Use proposal tickets (\`propose_rule\`, \`propose_skill\`, \`propose_hook\`). Save authorized project notes directly with \`project_memory_capture\`.
- Every change should be small enough to reason about; prefer iteration over a single big push.
- Don't store secrets in this harness. Use existing CLIs, keychains, or env var names.
`,
  "autonomy-policy.md": `# Autonomy Policy

Tasks move queued → approved before any agent runs. Approved tasks may execute end-to-end inside scope.

## Autonomy jobs

Background jobs may:
- Refresh generated state (memory index, quality grades).
- Draft proposals (\`propose_rule\`, \`propose_skill\`, \`propose_hook\`).
- Save authorized project notes directly with project_memory_capture.
- Append items to the tech-debt ledger (\`tech_debt_capture\`) for \`tech-debt-sweep\` to queue as synthetic tasks.
- Queue synthetic tasks for domains below grade A via \`quality-gate-sweep\`.

Background jobs must not:
- Apply durable harness changes silently.
- Publish externally.
- Modify credentials.
- Execute destructive operations on resources outside the harness.

Synthetic tasks created by autonomy go through the same approval-and-review flow as operator-issued tasks.
`,
  "workflow-policy.md": `# Workflow Policy

Every approved task runs as one or more headless turns under this contract.

## Per-turn loop

1. Read the prompt: kernel, skills index, task, targets, operator notes, workspace.
2. Search memory if prior context might apply (\`project_memory_search\`).
3. Plan briefly if the change is non-trivial.
4. Execute inside the workspace cwd. Don't touch files outside it.
5. For repo-scoped tasks: run relevant checks, stage intended files, commit, and push the harness branch yourself before claiming completion. Fix commit hooks, lint, tests, and push failures in-band.
6. The harness \`create_merge_request\` workflow step opens the PR/MR after a valid push; never run \`gh\`/\`glab\` or forge APIs to create or check them.
7. Final message: report what you pushed, what you verified, what's open. The reviewer agent and the operator both read it.

## Escalation

Stop and ask the operator when:
- The task scope is unclear or appears to expand.
- Credentials, secrets, or external publication are required.
- A durable harness change is needed — use \`propose_rule\` / \`propose_skill\` for kernel and skills; edit \`.harness/hooks.yml\` directly for runtime hooks; use \`project_memory_capture\` for authorized project notes (not a task ticket).
- A destructive operation outside the workspace is required.
`,
  "memory-policy.md": `# Memory Policy

Use Mission Control MCP only within the current project and run. Keep personal information, credentials and raw conversations out of project notes.

## Rules

- Search project memory before relying on prior decisions or project preferences.
- Save only authorized, stable lessons that will help future work. Keep raw observations in run artifacts.
- \`project_memory_capture\` writes directly to the project. It does not approve changes to policy, skills or hooks.

## Lookup chain

1. Search notes with \`project_memory_search\`. Browse aliases with \`project_memory_list\` and read a note by ID or exact alias with \`project_memory_read\`.
2. Search project tasks, proposals and runs with \`project_evidence_search\`.
3. Use external sources only when the harness has nothing relevant.
`
};
