---
title: Interface reference
description: Every MCP tool and HTTP route that Mission Control exposes, with inputs, responses and errors.
order: 2
---

# Interface reference

This page lists the MCP tools and the HTTP API that Mission Control exposes. Each entry is taken from the code: the tool definitions in `src/mcp/tools/` and the routers in `src/server/routes/`.

## Access rules

Mission Control listens on `127.0.0.1` and expects the exact host and port. Use it on a trusted personal machine. Local software and other accounts on the machine are inside the trust boundary.

Open the macOS shortcut or the private `file://` link printed at startup. The launch file posts a single-use code to `/auth/session`. The browser receives an HttpOnly, SameSite=Strict cookie for `/api`. Reopen the shortcut or file when the server restarts.

API clients can read `data/auth/token` under the Mission Control root and send `Authorization: Bearer <token>`. Keep the token out of URLs, logs and command arguments. It grants full API access, including terminal sessions. To rotate it, stop the server, remove the token file and restart.

API reads, writes, event streams and terminal WebSockets require authentication. Browser writes and WebSocket connections require the dashboard origin. Sam redeems a separate single-use proof through its paired viewer.

### Common response rules

- Any error thrown by a handler returns status 400 with `{ "error": "<message>" }`. Individual routes return other statuses where they are listed.
- Missing or invalid API credentials return 401. Host or Origin refusals return 403. Unknown `/api` paths return 404 with `{ "error": "API endpoint not found" }`.
- JSON bodies are limited to 1 MB; `/api/attachments` accepts up to 32 MB. A larger body returns 400.
- Routes marked "rate limited" return 429 once their per-minute limit is exceeded.
- Paths use `:name` for path parameters. Route ids are the values the server stores; they are not documented here.

## MCP tools

The `mission-control` server publishes the tools in `src/mcp/tool-registry.ts` over standard input and output. Each result contains one text block with formatted JSON. The five project memory tools require a current session for the enrolled project and run. If that session expires or closes, all five report an error. Other tools keep their own access requirements.

| Tool | What it does | Inputs (type, required) | Output |
| --- | --- | --- | --- |
| `project_memory_search` | Finds current project notes. | Required `query` string, optional positive integer `limit` (default 8) | Note summaries with IDs, revisions, aliases and snippets |
| `project_evidence_search` | Searches indexed project tasks, proposals and runs. | Required `query` string, optional positive integer `limit` (default 8) | Ranked evidence with source type, ID, title, score and snippet |
| `project_memory_read` | Reads the current note by ID or exact alias. A mismatched revision fails. | Required `id` string, optional positive integer `revision` | Note summary, content and provenance |
| `project_memory_list` | Lists current notes, newest first. | Optional alias `prefix` string and positive integer `limit` (default 50) | Note summaries with ID, project ID, revision, aliases, title, type and tags |
| `project_memory_capture` | Saves a project note. To revise one, supply its ID, an existing alias and its current revision. | Required strings `slug`, `title`, `content`, `rationale`. Optional `type` string and `tags` string array. Updates require `id` string and positive integer `expectedRevision`. | Saved ID, project ID, revision, aliases, title and capture status |
| `list_runs` | Lists runs, newest first from the store. | `taskId` string, optional; `limit` number, optional (default 50) | Array of `{ id, taskId, agent, status, startedAt, completedAt, blockedReason }` |
| `read_run` | Reads one artifact of a run. | `runId` string, required; `file` string, optional: `prompt.md`, `log.txt` or `summary.md` (default `summary.md`) | `{ runId, file, content }` |
| `list_tasks` | Lists tasks with their derived legacy status. | `status` string, optional; `limit` number, optional (default 50) | Array of `{ id, title, status, agent, turnCount, branch, runId }` |
| `read_task` | Reads a full task record, including messages. | `id` string, required | Task record (`HarnessTask`); throws if the id is unknown |
| `list_hooks` | Reads the hooks defined in `.harness/hooks.yml`. | none | The parsed hook list |
| `kernel_read` | Reads a kernel policy section. | `section` string, optional | Without `section`: array of section names. With `section`: the section text |
| `list_skills` | Lists approved skills with their descriptions. | none | Skill list |
| `read_skill` | Reads a local skill or a versioned AgentKit skill or Markdown reference. | `name` string, required | Skill name, content, source, and release version when available |
| `validate_project_job` | Checks a project job definition against the job schema without saving it. | `job` object, required | `{ valid: true, job }` or `{ valid: false, errors }` |
| `define_project_job` | Validates and saves a project job. | `job` object, required; `projectId` string, optional (defaults to the current project) | `{ ok: true, job }` or `{ ok: false, errors }`; throws if the project is unknown |
| `propose_rule` | Queues a change ticket for a `kernel/` file. | `targetPath`, `title`, `rationale`, `content` strings, required; `workflowId` string, optional | `{ id, status, targetPath }` |
| `propose_skill` | Queues a change ticket for `skills/<name>/SKILL.md`. | `name` (lowercase, dashes), `description`, `body`, `rationale` strings, required; `workflowId` string, optional | `{ id, status, targetPath }` |
| `propose_hook` | Queues a change ticket for a hook file. | `targetPath`, `title`, `rationale`, `content` strings, required; `workflowId` string, optional | `{ id, status, targetPath }` |
| `tech_debt_capture` | Appends an item to the tech-debt ledger that the tech-debt sweep job reads. | `title`, `description` strings, required; `agent` string (`codex` or `claude`), `projectId` string, optional; `targets` array of `{ path, kind }` (`file` or `directory`), optional | `{ id, status: "open", total, projectId? }` |

For `on_turn_start` hooks, set `required: true` to block startup when the hook fails or times out. Invalid `.harness/hooks.yml` configuration also blocks startup.

## HTTP API

The dashboard and browser devtools probe use paths outside `/api`. The `Input` column lists path parameters, query parameters and body fields. Responses are JSON unless the row says otherwise. Where a response is a domain object, its shape is defined in `src/core/types.ts`.

### Application and state

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/` | none | Current dashboard HTML with `Cache-Control: no-store` | 404 if the UI is missing |
| GET | `/index.html` | none | Same dashboard HTML as `/` | 404 if the UI is missing |
| GET | `/api/events` | none | Server-Sent Events stream of state changes (`text/event-stream`) | 403 |
| GET | `/api/menu-attention` | none | Coarse attention status: `clear`, `pending`, `pending-incomplete` or `stale`. No caching. | 401 if unauthenticated |
| GET | `/.well-known/appspecific/com.chrome.devtools.json` | none | 204 with no body; answers the browser devtools probe | — |
| GET | `/api/state` | none | Aggregate snapshot: root, connectors, tasks, runs, memory pages, autonomy jobs, projects, workflows, stage overrides, in-flight task ids, interactive sessions, editors, settings, agent config, usage snapshots, extensions, backup schedule. Field values depend on the local store | 400 |
| GET | `/api/state/preferences` | none | Workspace root and saved settings. No caching. | 400 |
| GET | `/api/state/shell` | none | Theme and registered projects. Uses the same Assistant availability headers and host restrictions as `/api/state`. No caching. | 400 |
| GET | `/api/state/scopes` | Repeat `scope` for `chrome`, `tasks`, `runs`, `memory`, `intake`, `autonomy`, `settings` or `connectors`. Optional `limit` from 1 to 200 per array (default 100). For later pages send only `cursor` from the last response | `snapshot`, zero-based `part`, selected `data` and `next` cursor or null. Snapshots last up to 60 seconds | 409 snapshot unavailable, restart the query. 422 invalid query |
| GET | `/api/backups/schedule` | none | Scheduled backup configuration and status | 400 |
| PUT | `/api/backups/schedule` | body: `enabled` boolean, `destination` path string, `intervalHours` integer from 1 to 8760, `retentionCount` integer from 1 to 30. All fields required | Updated schedule configuration | 400 invalid field values |
| GET | `/api/version` | none | Version status, current or last `attempt`, `recoveryDiagnostic` and `lastUpdate` | 400 |
| POST | `/api/version/check` | none | Refreshes the npm version cache and returns version status. | 429 rate limited or 502 registry check failed |
| POST | `/api/update/apply` | Required `mode` of `now` or `idle`, optional `target` version and internal return `route` | Immediate updates return `applying`, `attempt` and a private handoff capability. Idle updates return `queued`, `idleQueued` and `attempt`. | 400 invalid mode or package metadata, 409 unavailable, busy or changed target, 500 updater failed to start |
| POST | `/api/update/cutover` | Updater only. Installation bearer token and prepared attempt `id` | 204 followed by shutdown | 403 missing updater authorization, 409 attempt mismatch or active work during idle update, 429 over 30 requests per minute per IP, 503 shutdown unavailable |
| POST | `/api/shutdown` | Same Origin as the app, including port, and JSON body `{"confirmed":true}` | 202, then starts graceful shutdown | 400 confirmation missing, 403 origin mismatch, 415 JSON required, 503 unavailable |
| GET | `/api/targets/complete` | query `prefix` string, optional | Path completion candidates | 400 |
| GET | `/api/skills` | query `q` string, optional (max 200 characters) | `{ skills, kernelSections, agentKitVersion, agentKitWorkflowSkills }`; with `q`, also `textMatches`, the names of skills whose body contains `q` (case-insensitive) | 400 |
| POST | `/api/skills` | body `name` string (lower-case letters, digits, dashes), `description` string, `content` string, all required; `category` string, optional | 201 with the created skill record, written to `skills/<name>/SKILL.md` under the harness root with frontmatter | 400 invalid name, empty description or non-string fields; 409 name taken |
| GET | `/api/skills/:name` | path `name` | Skill record | 400 invalid name; 404 not found |
| PUT | `/api/skills/:name` | path `name`; body `content` string, required | Written skill record | 400 invalid name or non-string content; 403 read-only AgentKit skill; 404 not found |
| GET | `/api/kernel/:section` | path `section` | `{ name, content }` | 404 not found. Rate limited (60/min) |
| PATCH | `/api/settings` | body: any of `defaultAgent` (configured tool id), `theme` (`dark` or `light`), `projectsRoot` (string), `activityThresholds` (`staleMs` at least 30000, `longRunMs` at least 60000) | Updated settings | 400 on invalid values |
| PUT | `/api/settings/ai/:key` | Replace one AI preference with optional `toolId`, `modelPoolId`, and `effort`. Use an empty object to inherit. Keys include `default`, `light` (the Light jobs tier; may carry `toolId`), `intake`, `quickstarts`, `quality-gate`, `merge-request`, `terminal`, `autonomy:<projectId>:<jobId>`, and `workflow:<workflowId>:<stepId>`. The default tool uses PATCH settings. Workflow keys accept effort only. | Updated settings | 400 invalid key or preference |
| PUT | `/api/settings/ai-tier/:key` | Run one job on `main` (Main agent) or `light` (Light jobs). Body `{ "tier": "main" \| "light", "preference"?: { toolId?, modelPoolId?, effort? } }`. With `preference` the job's own setting and its tier are saved in one write, so both change or neither does. Saving the tier the job has by default removes the entry. Keys are the AI operations and `autonomy:<projectId>:<jobId>`. | Updated settings | 400 invalid key or tier |
| GET | `/api/settings/macos` | none | Reports whether the companion is available, enabled at login and running. Includes confirmed shortcuts when available, `shortcutsInitializing` during startup or a reason when unavailable. | 401 if unauthenticated |
| POST | `/api/settings/macos` | Set `action` to `enable`, `disable`, `start` or `shortcut`. For `shortcut`, supply `shortcut` (`sam` or `decisions`), `expected` (current binding) and `value` (new binding). Use 0 for Off, 1 for ⌃⌥Space, 2 for ⌃⌥M or 3 for ⌃⌥S. | Updated companion status. Only the registered macOS service can apply changes. | 400 for invalid actions or bindings. Conflicts preserve the current binding. |
| POST | `/api/settings/stage-agents/:stage` | path `stage`; body `agent` (configured tool id), required; `workflowId` string, optional (default `code-feature`) | Updated stage-agent overrides | 400 agent not configured |
| DELETE | `/api/settings/stage-agents/:stage` | path `stage`; query `workflowId`, optional (default `code-feature`) | Updated stage-agent overrides | — |
| POST | `/api/settings/stage-agents/:stage/adopt-legacy` | path `stage`; body `workflowId`, required | Updated stage-agent overrides | 400 missing workflowId |
| POST | `/api/settings/stage-model-pools/:stage` | path `stage`; body `poolId` (registered pool), required; `workflowId` string, optional (default `code-feature`) | Updated stage-pool overrides | 400 invalid pool |
| DELETE | `/api/settings/stage-model-pools/:stage` | path `stage`; query `workflowId`, optional (default `code-feature`) | Updated stage-pool overrides | — |
| POST | `/api/settings/stage-model-pools/:stage/adopt-legacy` | path `stage`; body `workflowId`, required | Updated stage-pool overrides | 400 missing workflowId |

### Tasks and daemon

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| POST | `/api/tasks` | body: `CreateTaskInput`; `attachmentIds` string array, optional; `reviewPreference` (`auto` or `plan_and_final`), optional | 201 with the created task | 400 |
| POST | `/api/tasks/delete` | body `ids` string array | Result of the bulk delete | 400 |
| PATCH | `/api/tasks/:id` | path `id`; body: any of `title`, `description`, `agent`, `effort`, `statusOverride` | Updated task | 400 |
| DELETE | `/api/tasks/:id` | path `id` | Result of the delete | 400 |
| GET | `/api/metrics` | Inclusive `from` and `to` dates (YYYY-MM-DD, up to 366 days), optional `tz` (default UTC), `interval` (day or week), `group`, `project`, `model`, `harness`, `provider`, `class`, `effort`, `workflow`, `step`, `billing`, `status`, group `value`, date `bucket` and `offset` | Totals, coverage, time series, group comparisons and up to 25 matching runs | 400 invalid date range, time zone, filter or offset |
| GET | `/api/history` | query `pageSize` (1 to 100, default 50), opaque `cursor`, `taskId`, `projectId`, and `runId`, optional | Newest-first installation history page with task metadata and continuation cursor | 400 invalid cursor |
| GET | `/api/tasks/:id/revision-evidence` | Task ID | Saved revision checks and delivery history | 404 no linked change, 409 link changed |
| POST | `/api/tasks/:id/revision-evidence` | Task ID | Refresh provider evidence. Read failures return saved history with an error | 404 no linked change, 409 link changed |
| POST | `/api/tasks/:id/refresh-pr` | Task ID | Refresh the linked PR or MR without starting an agent. Returns `{ outcome }` with `open`, `closed`, `merged`, `unknown` or `skipped`. A confirmed merge completes the ticket. | 404 missing task |
| GET | `/api/tasks/:id/review-team` | Ticket ID | Review team preview with configuration and reference | 404 missing ticket, 409 unavailable |
| POST | `/api/tasks/:id/review-team` | Ticket ID and preview `ref` | Pinned review configuration | 400 missing reference, 404 missing ticket, 409 changed or running |
| POST | `/api/tasks/:id/execution-budget` | Task ID, `policy` and operator `reason` | Updated task with recorded limits and reason | 400 invalid budget or task state |
| GET | `/api/tasks/:id/history` | path `id`; query `pageSize` (1 to 100, default 50) and opaque `cursor`, optional | Newest-first history page for the task | 400 invalid cursor |
| GET | `/api/review-inbox` | query `pageSize` (1 to 100, default 50) and opaque `cursor`, optional | Newest-first review events, unread count, and continuation cursor | 400 invalid cursor |
| POST | `/api/review-inbox/read` | body `eventIds` string array, at most 100 entries | `{ marked }`; unknown and previously read IDs are ignored | 400 invalid eventIds |
| POST | `/api/tasks/:id/approve` | Task ID and required `expectedRunId` and `expectedStepId` (string or null) | Approved task | 400 for missing fields, 409 for a stale attempt |
| POST | `/api/tasks/:id/approve-plan` | Task ID. Versioned reviews require `version` and accept an optional repository `contract`. Legacy reviews require `expectedRunId`, `expectedStepId` and `expectedUpdatedAt` | `{ task, turn }`; approval applies to the reviewed plan version | 400; 409 if the plan changed or the implement turn cannot start |
| POST | `/api/tasks/:id/request-plan-changes` | path `id`; body `version` number and `feedback` string, required | `{ task }` | 400; 409 if the plan changed |
| POST | `/api/tasks/:id/request-artifact-changes` | Task ID, current `version` and `feedback` | Reopened task with versioned feedback | 409 if the review changed |
| POST | `/api/tasks/:id/acknowledge-artifact` | path `id`; body `version` number, required | Updated task with the artifact handoff acknowledged | 400; 409 if the artifact version changed or is no longer awaiting review |
| POST | `/api/tasks/:id/cancel` | path `id` | Cancelled task | 404 not found; 400 |
| POST | `/api/tasks/:id/requeue` | path `id` | Requeued task | 400 |
| POST | `/api/tasks/:id/resume` | path `id` | Resume result | 409 if the task cannot be resumed; 400 |
| POST | `/api/tasks/:id/turn` | path `id` | Turn result | 409 if no turn can run; 400 |
| POST | `/api/tasks/:id/interactive/complete` | path `id`; body `outcome` (`done` or `blocked`), required; `note` string, optional | `{ completed, outcome, taskId }` | 400 invalid outcome; 409 if no interactive turn is waiting |
| POST | `/api/tasks/:id/bind-repo` | path `id`; body `path` string, required | `{ task, suggestedPath }` | 400 missing path; 404 not found; 409 while the task runs |
| POST | `/api/tasks/:id/open-in-editor` | path `id`; body `editor` (`vscode`, `cursor`, `codex` or `kiro`), required | `{ ok, editor, worktreePath }` | 400 invalid editor; 404 not found; 409 if the editor fails to launch |
| POST | `/api/tasks/:id/workflow-step` | path `id`; body `stepId` string and `action` (`approve`, `jump`, `rollback` or `skip`), required | Updated task | 400 invalid input; 404 no workflow run; 409 action not allowed |
| POST | `/api/tasks/:id/revert-step` | path `id`; body `stepId` required; `message` string, `attachmentIds`, optional; `run` boolean, optional (false skips the turn) | `{ task, turn }` | 400 missing stepId; 404 not found; 409 while running or if the revert fails |
| POST | `/api/tasks/:id/messages` | path `id`; body `author` (`operator`, `agent` or `system`, default `operator`), `body` string, `stepId` string, `noteOnly` boolean, `attachmentIds`, `expectedRunId` (string or null), `targetRunId`, `commandId`, `requiresPlanReview`, all optional | 201 with `{ message, turn, steering }` for a correction to a structured active run; otherwise `{ message, turn }` | 400; 409 stale attempt or command conflict |
| GET | `/api/tasks/:id/steps/:stepId/routing` | path `id`, `stepId` | Routing decision view | 404 task or decision not found |
| POST | `/api/tasks/:id/stage-reasoning-exceptions/:stage` | path `id`, `stage`; body `poolId`, required | Updated task with the accepted one-stage exception | 400 missing poolId; 404 task not found; 409 if the model no longer meets the exception constraints |
| DELETE | `/api/tasks/:id/stage-reasoning-exceptions/:stage` | path `id`, `stage` | Updated task | 400 |
| POST | `/api/tasks/:id/stage-agents/:stage` | path `id`, `stage`; body `agent`, a registered agent id, required | Updated task | 400 unregistered agent |
| DELETE | `/api/tasks/:id/stage-agents/:stage` | path `id`, `stage` | Updated task | 400 |
| POST | `/api/tasks/:id/stage-effort/:stage` | path `id`, `stage`; body `effort`, a valid effort level, required | Updated task | 400 invalid effort |
| DELETE | `/api/tasks/:id/stage-effort/:stage` | path `id`, `stage` | Updated task | 400 |
| POST | `/api/tasks/:id/stage-model-pools/:stage/preview` | path `id`, `stage`; body `poolId` required | Pin preview with warnings | 400 missing or invalid pool; 404 not found |
| POST | `/api/tasks/:id/stage-model-pools/:stage` | path `id`, `stage`; body `poolId` (registered pool), required; `acknowledgeWarnings` boolean, optional | Updated task | 400 invalid pool; 404 not found; 409 with `warnings` when confirmation is required and not acknowledged |
| DELETE | `/api/tasks/:id/stage-model-pools/:stage` | path `id`, `stage` | Updated task | 400 |
| POST | `/api/tasks/:id/pm-status` | path `id`; body `value` (`backlog`, `in_progress`, `in_review` or `done`), required | Updated task | 400 invalid value |
| POST | `/api/daemon/process-one` | none | Result of the processed task; empty body with 204 when no task is approved | 400 |

### Runs

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| POST | `/api/runs/:runId/kill` | path `runId` (UUID) | `{ killed: true, aborted }` | 400 invalid run ID, 409 for a stale attempt |
| POST | `/api/runs/:runId/cancel` | path `runId` (UUID) | `{ killed: true, aborted }`. Same behaviour as kill | 400 invalid run id |
| POST | `/api/runs/:runId/input` | path `runId`; body `text` string and `commandId` UUID, required for structured steering | `{ delivered, steering }` for structured runs; `{ delivered: true }` for legacy live input | 400 invalid input; 404 run not found; 409 stale attempt or command conflict |
| POST | `/api/runs/clean` | query `projectId` string, optional | Result of the clean | 400 |
| GET | `/api/runs/:runId/events` | path `runId`; query `since` number, optional (default 0) | Server-Sent Events: replays events after `since`, then streams live (`event: run-event`) | 400 invalid run id |
| GET | `/api/runs/:runId/tail` | path `runId`; query `since` byte offset, optional (default 0) | `{ size, chunk, endOfFile }`. `chunk` holds the log text after `since`; `size` is 0 if no log exists. Rate limited (600/min) | 400; 404 read error |
| GET | `/api/runs/:runId/routing` | path `runId` | Routing decision view | 404 not found |
| GET | `/api/runs/:runId/artifacts/:fileName` | path `runId`, `fileName` | File contents, sent as a file response. Rate limited (60/min) | 400 path outside the runs directory |

### Memory

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/memory/pages` | Query `projectId` | Project note summaries with IDs and revisions | 400 missing project ID |
| POST | `/api/memory/pages` | Body `projectId`, `slug`, `type`, `title`, `content`, optional `tags`. Updates require `id` and `expectedRevision`. | 201 with the saved note | 400 missing project ID, 409 duplicate name or stale edit |
| POST | `/api/memory/index/rebuild` | Body `projectId` | Index of current notes and project activity | 400 missing project ID or custom paths |
| GET | `/api/memory/index/search` | Query `projectId` and optional `q` | Matching notes and project activity with excerpts | 400 missing project ID |
| GET | `/api/memory/pages/{slug}` | Path `slug` can include a slash. Query `projectId` and optionally both `id` and `revision`. | Current note | 400 invalid reference, 404 missing note, 409 stale reference |
| DELETE | `/api/memory/pages/{slug}` | Path `slug`. Query `projectId`, `id` and the reviewed `revision`. | 204 with no body | 400 invalid reference, 404 missing note, 409 stale reference |

### Projects

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/projects` | none | Array of projects | 400 |
| GET | `/api/projects/backlog/counts` | none | Cached import counts by project, unassigned count, grouped assignment prompts and partial coverage flag | 400 |
| GET | `/api/projects/backlog/linked/:id` | local ticket `id` | Current cached source details or null without an active match | 400 |
| POST | `/api/projects/backlog/issue-assignment` | `connectionId`, issue `key`, `projectId` (null restores the source default), `action` (preview or confirm), preview `revision` on confirmation | Effective checkout and request evidence, or saved assignment | 400 |
| POST | `/api/projects/backlog/assignment` | source group `id`, `action` (later, preview or confirm), destination `projectId` or `repoPath` (under the Projects directory or the most recent native folder selection within 10 minutes) and optional `name`, preview `revision` on confirmation | Deferred group, preview or destination with optional binding retry | 400 |
| GET | `/api/projects/:projectId/backlog` | path `projectId` or `~unassigned`, optional query `source`, `label`, `readiness`, `search`, `page` | Up to 50 imports, counts, labels and connection coverage | 400 |
| POST | `/api/projects/pick-folder` | none | `{ path }`, or `{ canceled: true }` | 501 when no native picker exists |
| POST | `/api/projects` | body `repoPath` string, required; `name` string, optional | Created project. Quick starts and the quality gate are generated in the background | 400 missing repoPath |
| GET | `/api/projects/:id/trusted-verification` | Project ID | Approved policy or null | 400 unknown project |
| POST | `/api/projects/:id/trusted-verification/preview` | Proposed policy | Normalized checks, digest and current digest | 400 invalid policy |
| PUT | `/api/projects/:id/trusted-verification` | `policy`, `approvedDigest`, `expectedDigest` (null initially) | Approved policy | 400 invalid or stale approval |
| GET | `/api/projects/:id/isolation` | Project ID | Approved profile and host capabilities | 400 unknown project |
| POST | `/api/projects/:id/isolation/preview` | Proposed profile | Normalized policy, digest and current digest | 400 invalid profile |
| PUT | `/api/projects/:id/isolation` | `policy`, `digest`, `current` (null initially) | `{ ok: true }` | 400 invalid or stale approval |
| DELETE | `/api/projects/:id/isolation` | Current `digest` | Removes profile for new tasks | 400 missing or stale digest |
| GET | `/api/projects/:id/git-options` | path `id` | `{ dcoSignoff }` from the checkout's local Git configuration | 404 not found |
| PATCH | `/api/projects/:id` | path `id`; body: any of `name`, `status` (`active` or `paused`), `repoPath`, `repositoryUrl`, `dcoSignoff` (boolean), `executionBudget`, `delivery` | Updated project. A changed repo path also repoints the project's tasks. Save a path change before setting DCO sign-off | 400; 404 not found |
| DELETE | `/api/projects/:id` | path `id` | `{ deleted: true }` | 400 |
| GET | `/api/projects/:id/intake/session` | path `id` | Intake session | 400 project not found |
| POST | `/api/projects/:id/intake/reset` | path `id` | Intake session | 400 project not found |
| POST | `/api/projects/:id/intake/confirm` | path `id`; body `reviewPreference` (`auto` or `plan_and_final`), optional | 201 with `{ turn }` | 400 project not found |
| POST | `/api/projects/:id/intake/draft/dismiss` | path `id` | Intake session | 400 project not found |
| POST | `/api/projects/:id/intake/messages` | path `id`; body `body` string, `attachmentIds`, and `reviewPreference` (`auto` or `plan_and_final`), optional | 202 with `{ message, session }` | 400 project not found |
| POST | `/api/projects/:id/intake/queue/:itemId/retry` | path `id`, `itemId` | `{ session }` | 400 project not found |
| POST | `/api/projects/:id/jobs/:jobName/run` | path `id`, `jobName` | Job run result | 400 |
| POST | `/api/projects/:id/jobs/:jobName/run-mode` | path `id`, `jobName`; body `runMode`, optional (default `manual`) | Updated job | 400 |
| GET | `/api/projects/:id/quickstarts` | path `id` | Quick starts for the project | 400 project not found |
| POST | `/api/projects/:id/quickstarts/regenerate` | path `id` | Regenerated quick starts. Without a test runner, the response is the current state while generation runs | 400 project not found |
| GET | `/api/projects/:id/quality-gate` | path `id` | Quality-gate file: status, checks, rationale | 400 project not found |
| POST | `/api/projects/:id/quality-gate/regenerate` | path `id` | Regenerated quality gate, or the current state while generation runs | 400 project not found |
| POST | `/api/projects/:id/quality-gate/run` | path `id`; body `check` string, optional (one check; omit to run all) | Run summary: `outcome`, `pass`, `results`. A full run is saved as the last run | 400 project not found |
| PUT | `/api/projects/:id/quality-gate/checks` | path `id`; body `checks` array, required | Updated quality-gate file | 400 invalid checks, with `details`; 400 project not found |

### Proposals and runtime assets

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/plugins/agentkit` | none | Installed version, owning installation, affected workflows and selection fingerprint |
| POST | `/api/plugins/agentkit/check` | JSON object, same origin | Plugin status and latest verified release metadata |
| POST | `/api/plugins/agentkit/apply` | `action`, `fingerprint`, selected `version` and `digest` for install or update | Updated plugin status | 409 changed selection or active run |
| POST | `/api/proposals/compare-review-checks` | optional body `planningSkill` selects a catalog skill to compare against the current planning step | Paired replay evidence in a pending Code Feature workflow proposal | 409 comparison in progress, workflow changed, or active proposal |
| POST | `/api/proposals/:id/skill-evaluation/prepare` | Proposal ID, `projectId`, `candidate`, `caseIds` | Eligible cases and execution settings | 409 if unavailable |
| GET | `/api/proposals/:id/skill-evaluation` | Proposal ID | Latest evaluation report | Invalid proposal |
| POST | `/api/proposals/:id/skill-evaluation` | Proposal ID, `projectId`, `candidate`, `caseIds` | Evaluation status | 409 if unavailable |
| POST | `/api/proposals/:id/skill-evaluation/:action` | Evaluation inputs and `evaluationId` for `adopt` or `rollback` | Updated report | 404 for unknown action, 409 for conflicting evidence |
| POST | `/api/proposals/:id/approve` | path `id` | Proposal record | 404 not a proposal |
| POST | `/api/proposals/:id/reject` | path `id` | Proposal record | 404 not a proposal |
| GET | `/api/runtime-assets` | none | `{ manifest, migration }` | 400 |
| POST | `/api/runtime-assets/migrate` | none | Migration result | 400 |
| POST | `/api/runtime-assets/workflow-routing/preview` | body `workflowIds` string array, optional (omit to preview all) | `{ workflows, errors }`. Each workflow includes a source hash, selectable provider-to-role changes, and preserved stage pins | 400 invalid or unknown workflow ids |
| POST | `/api/runtime-assets/workflow-routing/apply` | body `workflows` array of `{ workflowId, sourceHash, paths }`, required | `{ converted }` with changed workflow IDs and paths | 400 invalid selection; 409 stale source hash, with `staleWorkflowIds` |
| GET | `/api/runtime-assets/:kind/:id/diff` | path `kind` (`workflow` or `skill`), `id` | Diff against the shipped asset | 400 unknown kind |
| POST | `/api/runtime-assets/:kind/:id/keep` | path `kind`, `id` | Updated asset state | 400 |
| POST | `/api/runtime-assets/:kind/:id/reset` | path `kind`, `id` | Updated asset state | 400 |

### Autonomy

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/autonomy/reviews/:id` | path `id` from a job review | Read-only status and available evidence for the selected attempt | 400 |
| POST | `/api/autonomy/reviews/:id/resolve` | path `id`, inspection `token`, `decision` (committed or retry) and `evidence` (completed or no_effect) | Recorded review outcome | 400, 403, 409, 415 |
| GET | `/api/autonomy/failed-jobs/:id` | job `id`, optional query `projectId` | Failure evidence and retry eligibility | 400 |
| POST | `/api/autonomy/failed-jobs/:id/retry` | job `id`, optional query `projectId`, body `requestId` and `failureAt` | Rerun result after checking current eligibility | 400, 403 |
| POST | `/api/autonomy/jobs/:id/run` | path `id` | Job run result | 400 |
| POST | `/api/autonomy/jobs/:id/run-mode` | path `id`; body `runMode`, optional (default `manual`) | Updated job | 400 |
| POST | `/api/autonomy/jobs/:id/status` | path `id`; body `status`, optional (default `paused`) | Updated job | 400 |

### Workflows

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/workflows` | none | Workflow summaries | 400 |
| GET | `/api/workflows/:id` | path `id` | Workflow definition with an `ETag` revision | 404 unknown workflow |
| POST | `/api/workflows/sync` | none | `{ synced, workflows }` | 400 |
| POST | `/api/workflows/validate` | body: workflow definition | `{ valid: true, workflow }`, or 400 with `{ valid: false, error }` | 400 |
| POST | `/api/workflows/serialize` | body: workflow definition | `{ yaml }` | 400 |
| POST | `/api/workflows/parse` | body `yaml` string, required | `{ workflow }` | 400 |
| POST | `/api/workflows` | body: workflow definition with `id` | 201 with the saved workflow | 400 invalid; 409 id already exists |
| PUT | `/api/workflows/:id` | path `id`; body: workflow definition whose `id` equals the path; `If-Match` header from the matching GET response, required | Saved workflow | 400 invalid or id mismatch; 404 unknown; 412 stale revision; 428 missing revision |
| DELETE | `/api/workflows/:id` | path `id`; `If-Match` header from the matching GET response, required | 204 with no body. The default workflow cannot be deleted. Rate limited (60/min) | 400 default workflow; 404 unknown; 412 stale revision; 428 missing revision |

### Agent configuration

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/agent-config` | none | `{ config, usage, runtimeDiagnostics }`. Diagnostics are empty in test mode | 400 |
| POST | `/api/agent-config/probe` | body `toolId` string, optional (omit to probe all) | `{ runtimeDiagnostics }` | 404 unknown tool |
| PUT | `/api/agent-config/tools` | body: tool definition | `{ config }` | 400 |
| POST | `/api/agent-config/tools/:id/enabled` | path `id`; body `enabled` boolean, required | `{ config }` | 400 invalid enabled; 404 unknown tool |
| DELETE | `/api/agent-config/tools/:id` | path `id` | `{ config }` | 400 |
| PUT | `/api/agent-config/pools` | body: model pool definition | `{ config }` | 400 |
| DELETE | `/api/agent-config/pools/:id` | path `id` | `{ config }` | 400 |
| POST | `/api/agent-config/pools/bulk-enabled` | body `toolId` string and `enabled` boolean, both required | `{ config }` | 400 missing or invalid fields; 404 unknown tool |
| POST | `/api/agent-config/models/discover` | body `toolId`, required (`codex` or `cursor`) | `{ config, discovered }` | 400 unsupported tool; 404 unknown tool; 500 discovery failed |
| GET | `/api/agent-config/detected` | query `tool` optional, `project` optional registered project id (adds its `.claude/settings*.json`), `refresh=1` bypasses the 5 minute cache | `DetectedTool[]` (provider, sources, models, `supersededPoolIds`; read-only, nothing saved) | 404 unknown tool or project |
| PUT | `/api/agent-config/profiles` | body: routing profile | `{ config }` | 400 |
| PUT | `/api/agent-config/routing-policy` | body `costPreference` (`included-first`, `no-extra-spend` or `balanced`) and `allowMetered` boolean | `{ config }` | 400 invalid or contradictory policy |
| POST | `/api/agent-config/usage/refresh` | none | `{ usage }` | 400 |
| GET | `/api/agent-config/extensions` | none | `{ registry, tools }` | 400 |
| POST | `/api/agent-config/extensions/discover` | none | `{ registry, results }`. No discovery runs in test mode | 400 |
| PUT | `/api/agent-config/extensions` | body: extension definition | `{ registry }` | 400 |
| POST | `/api/agent-config/extensions/install` | body `toolId` and `source`, required; `confirmed` must be `true`; `marketplace`, `marketplaceSource`, optional | `{ install, registry, discovery }`. Runs the tool's plugin install command | 400 without confirmation or with unknown tool |
| DELETE | `/api/agent-config/extensions/:id` | path `id` | `{ registry }` | 400 |

### Provider conditions

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/provider-conditions` | optional `pageSize` (1 to 100, default 50) and opaque `cursor`. Set `queue=1` for current warnings on Home or `dismissed=1` for dismissed warnings. | Provider condition page with unread and total counts and continuation cursor. Dismissed warnings stay in history. | 400 invalid cursor |
| POST | `/api/provider-conditions/read` | body `episodeIds` string array, at most 100 entries | `{ marked }` | 400 invalid episodeIds |
| POST | `/api/provider-conditions/restore` | `id` and `lastSeenAt` from the dismissed warning | Restores an open warning | 400 invalid input, 409 changed warning |
| POST | `/api/provider-conditions/dismiss` | body `id` and `lastSeenAt` from the displayed warning | `{ dismissed: true }` hides that warning from Home and desktop alerts. Tool availability stays unchanged. | 400 invalid input, 409 if the warning changed or closed |

### Terminal

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/terminal/sessions` | none | `{ sessions }` | 400 |
| GET | `/api/terminal/sessions/:id` | path `id` | Session record | 404 not found |
| POST | `/api/terminal/sessions` | body `kind` (`shell` or `agent`, default `shell`); for agents `toolId`, `modelPoolId`, and `effort` optionally override the agent terminal settings; `taskId`, `cwd`, `label` optional; `cols`, `rows` numbers, optional | 201 with the session. 200 with the existing session when the task already has a live terminal | 400 agent has no interactive mode; 404 task or tool not found; 500 spawn failed |
| DELETE | `/api/terminal/sessions/:id` | path `id` | 204 with no body | 404 not found |

### Attachments

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| POST | `/api/attachments` | body `filename` and `data` (base64), required; `mimeType` string, `source` (`intake` or `workflow`, default `workflow`), optional | 201 with the attachment record | 400 missing fields or empty data |
| GET | `/api/attachments/:id` | path `id` | File bytes with `Content-Disposition: attachment`. Rate limited (60/min) | 404 unknown or missing blob |

### Connectors

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/assistant/mcp` | None | Reviewed sources and authentication state | 409 if unavailable |
| POST | `/api/assistant/mcp/discover` | Endpoint, account, resource, time window, read kind and optional credential | Server identity and advertised tools | 400 for invalid input or failed discovery |
| POST | `/api/assistant/mcp/probe` | Discovery `input` and selected `tool` | Sample, model destination and review reference | 400 for an unsupported read |
| POST | `/api/assistant/mcp/enable` | `review` reference | Bound read source | 400 for stale review |
| POST | `/api/assistant/mcp/remove` | Source `id` | 204 with no body | 400 if removal fails |
| POST | `/api/connectors/:connectionId/gh-preview` | `connectionId` of an unverified GitHub CLI connection | Active CLI account’s `login` and numeric ID as a `subject` string. Does not change the connection. | 400 if the connection is ineligible or the CLI account cannot be checked |
| POST | `/api/connectors/:providerId/connect` | `providerId` (`github`, `gitlab` or `clickup`). Body: `method` (`token` by default) and `token`, or `method: gh` for GitHub CLI. Use `enroll: true` for a new account or `connectionId` to select an existing one. For CLI verification send the confirmed `verifySubject` string. For refresh send the current `refreshGeneration` integer instead. | Connection record | 400 for invalid input, an account mismatch or a stale generation |
| PATCH | `/api/connectors/:connectionId` | path `connectionId`; body `config` object | Updated connection | 400 |
| DELETE | `/api/connectors/:connectionId` | path `connectionId` | 204 with no body | 404 not found |
| GET | `/api/connectors/:connectionId/resources` | path `connectionId`; query `refresh` (`1` or `true`), optional | Resource list | 400 |
| POST | `/api/connectors/:connectionId/import` | path `connectionId`, optional query `scope` from Backlog to reject changed accounts, `refreshDependencies=1` for current blockers, `coverage=1` to enable `continuation` and `incremental=1` | Discovered open tickets with source links and requested scan progress | 400 |
| GET | `/api/connectors/:connectionId/automation` | path `connectionId` | Selected sources, trusted IDs, comment cutoff, revision and GitHub or GitLab poll status | 400 |
| POST | `/api/clickup/reviewed-comment/preview` | `taskId` of a linked ticket | Destination, milestones, proposed text and review attempt | 403, 409 |
| DELETE | `/api/clickup/reviewed-comment/preview/:attempt` | `connectionId` | 204, cancels an unused preview | 409 |
| POST | `/api/clickup/reviewed-comment/submit` | `taskId`, `connectionId`, `attempt`, edited `text`, `authorize: true`, `confirm: true` | Verified link, pending state or repeat warning. Only an exact repeat needs `repeatAcknowledged: true` | 400, 403, 409, 429 |
| GET | `/api/clickup/reviewed-comment/pending/:taskId` | Local ticket ID | Pending attempt, latest verified receipt or null | 409 |
| POST | `/api/clickup/reviewed-comment/reconcile` | `connectionId`, `attempt` | Checks without reposting. If ClickUp returned no ID, inspect the candidate and pass its `confirmCommentId` to acknowledge it | 403, 404 |
| POST | `/api/connectors/:connectionId/automation` | `source` (GitHub owner/repository, numeric GitLab project or subscribed ClickUp list), `enabled`, `authors` (numeric IDs as strings), optional `paused`, `revision` (null for new enrollment) | Updated sources. Saving grants no upstream write access. | 400 |
| GET | `/api/connectors/:connectionId/issues` | path `connectionId`, optional query `coverage=1` | Last discovered tickets and requested scan progress | 400 |
| POST | `/api/connectors/:connectionId/issues/start` | body `key` from discovery, optional `scope` from Backlog and `expectedProjectId` to reject a changed destination | Linked local task | 400 |
| GET | `/api/connectors/legacy-pr-plans` | none | Dismissible GitHub PR imports | 400 |
| POST | `/api/connectors/legacy-pr-plans/dismiss` | body `ids` array from preview | Number dismissed locally | 400 |

### Gmail and Google Calendar

Google connections start with read-only access. Gmail replies require separate consent and a verified self-reply for that grant. Moving an event requires separate Calendar consent. Sharing with Sam and background monitoring are separate choices. Changes require the dashboard’s own origin (403 otherwise). POST and PATCH require JSON (415 otherwise).

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/connectors/google` | None | Client availability, accounts, shared calendars, monitoring status and Sam’s destination when configured | 400 if settings are unavailable |
| POST | `/api/connectors/google/client` | Desktop client JSON with `installed.client_id` and `installed.client_secret` | 204 | 400 if configuration fails |
| POST | `/api/connectors/google/:provider/connect` | `gmail` or `google-calendar` and an empty JSON object | Sign-in attempt `id` and Google authorization `url` | 400 if the provider is unknown or sign-in cannot start |
| GET | `/api/connectors/google/pending/:id` | Sign-in attempt ID | `pending`, `connected`, `cancelled` or `failed`, with `accountId` when connected | 400 for an unknown attempt |
| DELETE | `/api/connectors/google/pending/:id` | Pending sign-in attempt ID | 204 | 400 if the attempt is no longer pending |
| GET | `/api/connectors/google/accounts/:id/calendars` | Calendar connection ID | Available calendars with `id`, `label` and `primary` | 400 if the account or calendar list is unavailable |
| PATCH | `/api/connectors/google/accounts/:id` | `share` boolean, Sam’s `target` ID when sharing, `calendarIds` for Calendar and optional `monitor` boolean | 204 | 400 for an invalid account, destination or selection |
| POST | `/api/connectors/google/accounts/:id/reply` | Gmail connection ID | Starts separate consent for replies | 400 unavailable account |
| POST | `/api/connectors/google/accounts/:id/reply/verification` | `action` of `preview`, `send`, `cancel` or `reconcile`. Send and cancel require the preview `ref`. | Self-reply preview or verification outcome. Reconciliation only reads Gmail. | 400 invalid action or unavailable grant |
| DELETE | `/api/connectors/google/accounts/:id/reply` | Gmail connection ID | 204, removes reply access and keeps reads | 400 unavailable account |
| POST | `/api/connectors/google/accounts/:id/calendar-move` | Calendar connection ID and an empty JSON object | Starts separate consent for event moves | 400 unavailable account |
| DELETE | `/api/connectors/google/accounts/:id/calendar-move` | Calendar connection ID | 204, removes move access and keeps reads | 400 unavailable account |
| DELETE | `/api/connectors/google/accounts/:id` | Connection ID | `revocation` is `local` when another connection shares the grant, otherwise `revoked` or `unconfirmed` | 400 if disconnection fails |

### Intake

| Method | Path | Input | Response | Errors |
| --- | --- | --- | --- | --- |
| GET | `/api/intake/session` | none | Intake session | 400 |
| POST | `/api/intake/reset` | none | Intake session | 400 |
| POST | `/api/intake/confirm` | none | 201 with `{ turn }` | 400 |
| POST | `/api/intake/draft/dismiss` | none | Intake session | 400 |
| POST | `/api/intake/messages` | none | Always refused: ticket intake requires a project | 409 |
