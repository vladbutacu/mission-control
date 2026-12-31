# Changelog

## 0.27.0

### Minor Changes

- ee3eb0d: Manage the macOS menu bar companion in Settings. Turn it on or off, check whether it’s running, and set shortcuts for Sam and Needs you. The menu bar shows the Mission Control icon with a dot for pending work.

### Patch Changes

- 900ca21: Mission Control stays available while updates install and shows progress, failure details and retry options. The macOS launcher can repair an interrupted installation.
- 3db6bd0: Refresh linked pull request state when opening a task or requesting a refresh, and show the next action during review handoff.

## 0.26.3

### Patch Changes

- 185b290: Long-running tickets with recent activity stay in Running. The dashboard and macOS menu only flag an active turn as stalled when it stops reporting progress.
- 36f27ff: Mission Control blocks startup during self-updates and checks that SQLCipher loads and a terminal can open before reporting success.
- 185b290: Mission Control can resume unfinished local implementations automatically when the agent reports progress and the workspace contains new edits. Repeated edits stop for inspection. Setup retries no longer consume the allowance for reviewed edits.
  
  When verification times out under heavy host load, Mission Control can wait for load to ease and retry once on the same saved edits. The agent must report passing results for the deferred checks before submitting.
  
  When a reviewer requests changes, the author receives the task, saved plan, loaded skill and findings together. Retries for that review start with a fresh allowance.
  
  Local reviewers report checks that require a published PR and later manual verification separately. Missing evidence required for local review still blocks publication.
- 02beb5d: Open Sam and Needs you from the optional macOS menu bar companion, configure separate shortcuts, and review quick capture drafts before sending.
- 185b290: Mission Control can recover a verified implementation checkpoint after a restart before setup starts. It stops for inspection if the workspace changed.
- 185b290: Plan review sends new findings back to the planner automatically. If a rejected plan or the same findings recur, the ticket asks for your input.
- 02beb5d: Continue code review while revisions advance and reviewers identify new issues. Pause for a decision when the work or findings repeat.
- 185b290: Mission Control verifies project tools before installing dependencies and uses the selected versions for agent turns and checks. New macOS worktrees use a path without spaces to support native builds.

## 0.26.2

### Patch Changes

- 010ff50: Planners can inspect source files and tests when revising a plan after review, even if a project note was unavailable. The conversation and live run show the plan or error message without the surrounding JSON.
- 0e6eba2: On macOS, Update now reopens Mission Control and signs you back in after the service restarts. Idle updates stay in the background.

## 0.26.1

### Patch Changes

- 790a145: Keep plan review verdicts separate from progress updates and show findings in the conversation. Ask planners to check existing code and tests before proposing changes. Move issue labels to Properties and remove duplicate source details from the ticket header.

## 0.26.0

### Minor Changes

- aa409ab: Compare two tickets side by side, review deliverable versions and request revisions from the ticket. Track cost and elapsed time per accepted delivery, then evaluate proposed skill changes on held-out tasks before adopting them.
  
  Sam can schedule engineering briefings, cite project history and query approved read-only MCP sources. On macOS, an optional menu bar shortcut opens Sam or pending decisions.
- 0c86559: Run independent correctness and test coverage reviews on Code Feature tickets. In Sam, triage Slack mentions privately, draft replies locally and ask questions about selected Google Docs with citations. Share only reviewed excerpts with authorized projects.
- 1540dfd: Browse synced issues in project Backlogs and find unmatched imports in Unassigned. GitHub and GitLab sync can resume interrupted scans. Home and the top bar now count pending job reviews consistently. Open a review from Home to inspect the selected attempt. A compact Settings menu leaves more room for account details.
- 4eec75b: Resolve uncertain job outcomes and retry eligible failures from Home. Assign imported issues to projects, see which blockers prevent planning, and set execution requirements when approving a plan.
- 44cfd8a: Verify Gmail reply access with a test reply in a dedicated conversation with yourself. Review each reply before sending and check an uncertain result without sending a duplicate.
- 44cfd8a: Draft a customer reply from a linked ticket’s delivery evidence, review a Google Calendar move before applying it, or post selected milestones to a linked ClickUp task. Each action needs separate approval.
- 95ffca6: Assign individual issues to projects and review plans from Home. Enable automatic planning for selected GitHub, GitLab and ClickUp sources with an MC label or tag, or a trusted @mc mention. Open blockers prevent planning. ClickUp no longer accepts @omc.
- 2512985: Manage imported issues in project backlogs and prioritize decisions on Home. Set execution budgets, approve isolated Docker profiles and trusted checks, and track revisions through deployment. Grant Sam scoped project access and review ticket creation before confirmation.

### Patch Changes

- 44cfd8a: Rate-limit Gmail verification and ClickUp comment requests. Update Zod and domutils to patched versions.

## 0.25.2

### Patch Changes

- f05020e: Home now shows background job reviews as color-coded rows in Needs you. In Settings, you can verify or refresh an existing GitHub CLI connection without losing project selections or linked issues.
- 18c9ee0: Prevent an intermittent database error when multiple Assistant tasks open encrypted storage at startup.

## 0.25.1

### Patch Changes

- 26b23ec: Show the update button in the header as soon as an automatic or manual check finds a newer version.

## 0.25.0

### Minor Changes

- 04e2796: Use Pi as a workflow agent for interactive authoring, unattended execution, and read-only planning and review. Mission Control detects available Pi models and tracks session activity and token usage.

## 0.24.1

### Patch Changes

- 76d7c6e: Keep scheduled jobs from timing out during Mac sleep and flag interrupted runs for review so they no longer block plugin updates. Unattended agents can read Mission Control data within their project without interactive approval. Failed tool calls now block the review and preserve its backlog.

## 0.24.0

### Minor Changes

- 4c5e0a1: Configure Sam with a self-hosted or hosted model. Review connections between saved facts in the memory graph. Ask Sam to add or remove a connection and confirm the proposed change in Chat.
  
  Connect Gmail and Google Calendar in Settings and choose which accounts Sam can read or monitor. If Google sign-in is unavailable, use **Advanced setup → Import client JSON** to supply your own Google Desktop OAuth client. Review suggestions in Inbox, edit proposed replies and event changes, save facts and follow-ups, and manage in-app reminders and recurring Inbox reviews. Google access stays read-only.
  
  Existing installations must upgrade project notes before startup. Back up first and run `mission-control memory upgrade` to preview the one-way transition. Review the counts before confirming. Earlier versions cannot open the upgraded state. Imported notes retain their modification dates.
  
  The 0.24 CLI restores 0.23 backups to a fresh directory for upgrade. Pre-upgrade archives contain plaintext notes. For backups made after the upgrade, full note recovery requires the original project enrollment and unchanged notes. Use `mission-control backup restore <archive> <fresh-root> --without-project-notes` to recover other state with projects paused. Connector credentials and external repositories stay outside backups.
  
  Verify existing GitHub CLI accounts in Settings to keep issue links. Interrupted ClickUp writes require review through `mission-control jobs inspect clickup-ticket-sync` before retrying. Google authorization failures suspend access to Sam’s saved records and schedules until you reconnect.
  
  Installation requires Node.js 22.19.0 or later, Pi and SQLCipher. Building native dependencies requires a C++ toolchain and Python. Linux also requires OpenSSL development files.
  
  Sam keeps conversation history separate for each installation. Older chats remain encrypted but may be unavailable when Mission Control cannot verify their original installation and account grants. After a Google sign-in expires, reconnect and confirm the same sources to resume access.

## 0.23.0

### Minor Changes

- 5defc26: Settings now has one grouped menu on the left instead of tabs and pills, with a title on each page. Saved models can be removed from the pool. A model has one intelligence tier; the separate reasoning class is gone and old files still load. A pinned model now follows to another tool that offers the same model, instead of failing with "belongs to codex, not opencode". Maintenance jobs, model rows and the skill Compare button no longer overflow or clip.

## 0.22.2

### Patch Changes

- ec9339f: Prevent repeated failed ticket checks and block failed required startup hooks.

## 0.22.1

### Patch Changes

- 5500bc0: Keep workflow review and investigation stages in the task's existing worktree so they can inspect the implementation in context.

## 0.22.0

### Minor Changes

- 002f38b: Choose a model for each workflow step using intelligence tier, supported features, quota and estimated cost. Configure model profiles in Settings and compare cost, usage, retries and review results over time in Metrics.

### Patch Changes

- 05fe2fa: Preserve JSON artifacts in streamed agent replies

## 0.21.0

### Minor Changes

- 23b4a63: Review new Code Feature plans before requesting operator approval. Existing tasks keep their workflow version.
- 6c66c8a: Add `mission-control app install` on macOS. It registers a user background service that starts at login and creates a Finder shortcut with the Mission Control icon. The dashboard opens in your browser and stays available after Terminal closes. The shortcut is generated locally without Apple signing or notarization.

### Patch Changes

- c9744ea: Recover interrupted conversation requests on startup so they can be retried.

## 0.20.1

### Patch Changes

- e55bf73: Discover FreeHand models across signed-in providers and save provider-specific models to the pool.

## 0.20.0

### Minor Changes

- 91ac470: Add opt-in FreeHand ACP support and remove the built-in Mission Control Agent.

## 0.19.0

### Minor Changes

- f1ebe4a: Adds local review and checked publication to Git-backed workflows, prepares isolated dependencies for linked worktrees, and improves retry recovery and check diagnostics.

## 0.18.1

### Patch Changes

- 6da0f12: Allow projects to be renamed and linked to GitHub or GitLab repositories. Imported issues now attach to matching local projects.

## 0.18.0

### Minor Changes

- dd5f919: Discover open issues in Connectors and start planning selected tickets. Linked tickets retain their source URL and synchronize closure. Previously imported GitHub PR plans can be dismissed locally.

### Patch Changes

- 5fa7a73: Improve agent workflow execution, worktree setup, settings controls, and the project site.
- 5fa7a73: Keep Daemon jobs within the scrollable System Settings page.
- 09494cd: Remove redundant UI guidance and make task, project, search, and connector labels more concise.
- 5fa7a73: Move workflow update review into the Workflows catalog and consolidate system maintenance history.

## 0.17.0

### Minor Changes

- bbb1937: Mission Control supplies its own harness operations. Portable workflow skills come from the selected AgentKit plugin. Local customizations take precedence. Run and proposal evidence identifies the exact documents used, including AgentKit references supplied with a Mission Control skill.
  
  Manage AgentKit releases in Settings. Disconnecting a shared installation or removing a managed copy shows which workflows will lose access.
- bbb1937: Compare how Code Feature reviews report mechanical checks from Settings in Daemon jobs. Inspect the paired replay and approve or reject the proposal. Approval records the decision. Enable the change separately in Workflows.

## 0.16.0

### Minor Changes

- 5bb60c8: Rework the ticket screen: the conversation takes 60% of the width and the side column holds the approved plan, the agent row and the live run; from 2200px the live run gets its own column. The plan shows a short summary and Changes list, and "Show full plan" renders it as markdown without the code fence and `<proposed_plan>` wrapper. The request, why the workflow was chosen, ticket facts, reviews, timeline and usage move to a "Request and details" sheet. An Implement retry that ended without a commit reads "Retry 1 of 2 · no commit yet" in the chat and the state line, and the stopped state reads "Implement stopped: no new commit". Esc now closes read-only edit dialogs on the first press.

### Patch Changes

- c9e9223: Fix the Implement step prompt so agents may edit, commit and push, show the agent and model that actually ran a failed step, and stop showing "Workflow completed" for a failed step.

## 0.15.1

### Patch Changes

- 6cf91eb: Fix two data-safety bugs in file updates. A waiter can no longer remove a live lock while clearing a stale one, so two processes cannot hold one lock. A record that cannot be parsed is now kept as `<file>.corrupt-<time>` with a warning, instead of being overwritten with the fallback.
- e9ca6cc: History pages no longer skip events when ids differ only in case. The index and the page cursor now use the same order, and indexes saved in the old order rebuild on first read.
- 0ab2553: A retried intake request no longer gets stuck as pending when the retry lands just as the previous queue run finishes.
- 0bbf1e9: Run from source on Node 26. `src/` now uses erasable TypeScript syntax only, and the scripts no longer pass `--experimental-transform-types`.

## 0.15.0

### Minor Changes

- 1171aea: Settings > Agents now has a Main agent and Light jobs. Light jobs start as "Same as Main agent", so nothing changes until you pick a light model. Jobs set differently from their agent are listed as exceptions under Advanced. Tools & models shows an on/off switch and "n of m models in pool" for each tool, and tool names no longer break across lines. The agent terminal launcher is removed from Settings; tickets still open a terminal on the Main agent, and a saved terminal setting still applies.
- 7cffd24: Home is one "Needs you" queue grouped by action, most urgent first, with one colour and icon per kind of attention across Home, the top bar, the ticket header and status badges. The top bar shows a running chip that opens the running list and one "need you" chip that matches the queue. The review inbox leaves Home, alerts get an On/Off switch with a "Blocked in browser" fix dialog, and the ticket Activity tab lists its reviews.

## 0.14.0

### Minor Changes

- f96d363: Skills, Connectors and Workflows now use clickable rows that open edit dialogs instead of Edit buttons and full-page editors. Dialogs warn before discarding unsaved changes, keep destructive actions at the lower left behind a confirm, and become full-screen sheets on phones. Search says what it covers and offers Clear filter. A failed load shows the server's message with Retry, next to the selected row on narrow layouts. In Settings, the catalog detail no longer gets squeezed between 1081 and 1440 px. You can create skills, preview Markdown while editing, and optionally search inside skill text.
- 94f2ce5: Reorganize Settings into top tabs (Agents, Workflows, Skills, Connectors, Projects, System). Rows open edit dialogs instead of Edit buttons. Tools & models now shows each tool's detected provider, source and models, with per-tool and all-tool Re-scan and Add to pool.
- 3fbdcbd: Add GET /api/agent-config/detected, a read-only view of the provider and models each agent tool really has configured (Claude Code overrides such as Z.AI, opencode providers, Codex config, Kiro models). Saved pools that do not fit an overridden provider are no longer routed to.

### Patch Changes

- dd7fd6d: The in-progress ticket screen is rebuilt around one signal. The header band says the ticket's state, whether you need to act and what to do, with one primary action. A slim stepper replaces the workflow canvas, except for workflows with parallel lanes. The conversation fills the height and opens on the newest message, with the message box pinned below it. "Propose a plan change" replaces the plan-change checkbox. The plan sits beside the conversation in plain words, with its history one click deeper. Agent, model and effort show once, in a row that opens a dialog, and the dialog asks before it discards unsaved changes. From 1800 px the Live log and Timeline get their own column.

## 0.13.0

### Minor Changes

- 2cc91ee: Route workflow stages automatically and surface actionable provider warnings.

## 0.12.1

### Patch Changes

- c9cdcfb: Delete individual tickets or select multiple tickets in a project. Mission Control stops active runs before removing tickets and keeps run history and shared project memory.
- c9cdcfb: Project intake now identifies a missing checkout and tells you where to update its path. When the classifier process fails, intake reports the provider error immediately.

## 0.12.0

### Minor Changes

- f9b1858: Add task usage reports, a durable review inbox, verified and scheduled backups, and searchable operational history.

### Patch Changes

- 8a06451: Update the running npm installation in place when the npm command uses a different global prefix.

## 0.11.1

### Patch Changes

- 7f7bf81: Add manual update checks and restore graceful web shutdown.

## 0.11.0

### Minor Changes

- 12d4de7: Add configurable AI tool, model and reasoning effort defaults and operation overrides, and classify new tickets with the configured default agent.

### Patch Changes

- 265661b: Ignore Forge review state after a pull request is merged, closed, or cancelled, and show active Forge reviews on their project pages.

## 0.10.0

### Minor Changes

- 43e61e3: Add adaptive plan review and task steering

## 0.9.2

### Patch Changes

- ebd7bc3: The npm package is smaller: the evaluation test fixtures are no longer shipped in it.
- 9cbabb3: Mission Control no longer has a shutdown button in the app bar or on the Maintenance page. Stop it from the terminal with `mission-control stop` or Ctrl+C, and `mission-control stop` now sends SIGTERM to the running server instead of calling an HTTP endpoint.

## 0.9.1

### Patch Changes

- 2907293: Enforce the workflow state machine on per-step controls. Approve step is disabled and rejected server-side unless the step is the active decision point and the agent is idle, so a workflow can no longer be advanced while the agent is working or by pre-approving an unreached gate. Done/Block now render only for the active step's live interactive session.
- 2907293: Forward the conversation plan step's plan into the implementation step's prompt. The conversation completion branch advanced on plan emission without writing the plan into `task.description` (the only channel the implement prompt reads), so conversation-based workflows (code-feature et al.) ran implementation without the plan. Now mirrors the read-only-investigation branch.
- 2907293: Guard against discarding unsent operator input when advancing a workflow step. Approving a step that has an unsent draft in the step conversation now prompts for confirmation before discarding it, instead of silently dropping the text.

## 0.9.0

### Minor Changes

- 924a2c5: Phase 1 execution contracts: step-aware prompts with required skills, read-only investigation steps, safe runtime asset migration, artifact-specific review profiles, and workflow-scoped stage agent overrides.
- 924a2c5: Phase 2 observability and routing: normalized usage events, model identity and cost modes, capability profiles, quality-first routing with transparency, effort policy, and operator-facing routing/usage surfaces on workflow steps and runs.

### Patch Changes

- 924a2c5: Establish Phase 0 measurement foundation for workflow/agent optimization: read-only runtime inventory, versioned eval corpus v1, and baseline metrics/report CLI with stable IDs and honest unknown token/cost fields.
- 924a2c5: Review fixes: workflow pool pins fail loudly like task pins, legacy stage overrides preserved in ambiguousLegacy, and stage model pool setup uses migrated agent overrides.
- 924a2c5: Surface Claude Code usage/billing limit failures in task blocked reasons instead of a generic exit-code retry.

## 0.8.0

### Minor Changes

- 4105cf2: Move ClickUp ticket sync onto the ClickUp connector, harden mobile catalog/settings layouts, and expand agent setup (models, CLI install/login, home onboarding).

  - ClickUp connect activates ticket sync; disconnect pauses it. Controls live on the connector page instead of Settings → Maintenance.
  - Mobile-first catalog/settings CSS so Connectors and Autonomy stay visible and usable on small viewports; AGENTS.md frontend layout rules + overflow audit script.
  - Agent settings: model pools/modal, Cursor model discovery, CLI install/login terminal, extensions modal, and home CLI onboarding checklist.
  - Theme and workflow UI polish (graphite light theme, denser connector account/sync, MR chip, canvas pan/pinch).

## 0.7.2

### Patch Changes

- 09d90fa: Interactive implement turns auto-advance when the agent finishes so automated steps can chain.

  - Authoring/implement PTY sessions auto-complete on process exit (success) or when the harness branch is committed, clean, and pushed — Done is no longer required to unlock create_merge_request / review.
  - Planning/conversation stays operator-driven (Done) so questions are not skipped when the CLI exits.
  - Operator can still type into the TUI anytime and use Done / Block.
  - Git handoff is always checked on interactive Done for repo author steps (not only when reply text looks like a final answer).

- 610b9ed: Fix update modal auto-recovery: after "Update now" the modal now polls until the server restarts and reloads the page automatically, instead of sitting on a "Restarting..." message that required a manual refresh.
- 09d90fa: Fix plan/conversation workspace cwd: agents (interactive and headless) start in the project directory instead of Application Support scratch.

  - Non-mutating steps use the destination project path so agents can inspect the real codebase.
  - Isolated harness worktrees still apply only to repo-changing steps (implement, review, MR, conflicts).
  - Scratch remains only when a task has no project target.
  - Push-flow heuristics require a harness worktree branch so plan turns on the main checkout never look like a completed author push.

## 0.7.1

### Patch Changes

- 33b0eb7: Fix plan/conversation workspace cwd: agents (interactive and headless) start in the project directory instead of Application Support scratch.

  - Non-mutating steps use the destination project path so agents can inspect the real codebase.
  - Isolated harness worktrees still apply only to repo-changing steps (implement, review, MR, conflicts).
  - Scratch remains only when a task has no project target.
  - Push-flow heuristics require a harness worktree branch so plan turns on the main checkout never look like a completed author push.

## 0.7.0

### Minor Changes

- 34102eb: Interactive agent terminal for plan/authoring workflow steps, with dual-mode routing and denser ticket UI.

  - **Interactive PTY turns:** human-facing `conversation` / `agent_turn` steps run the real agent TUI (Claude, Codex, etc.) in a `node-pty` session; the UI attaches via xterm.js + WebSocket. Operator **Done** / **Block** advances or blocks the step — quitting the CLI alone does not.
  - **Same prompt as headless:** interactive launch passes model, effort, plan/execute mode, and the harness task prompt on argv (file fallback for large prompts), so the operator watches the same work the harness started — not an empty second session.
  - **Headless stays for automation:** review, remediation, ACP, and classify remain non-interactive print/exec runs.
  - **Ticket UI polish:** collapsible left rail with hover tips; workflow canvas/details vertical split defaults and collapse; denser step chrome (settings + Approve/Done/Block on one row); removed step-level project rebinding, Skip, minimap, and redundant terminal chrome.

## 0.6.0

### Minor Changes

- 7d622ab: Per-step model selection, configurable model lists, and clearer agent failure reporting.

  - **Per-step model:** pin a specific model for any workflow step, or leave it on Default. Default now means "run the tool with whatever model it is currently configured against" — mission-control no longer forces a model by default, so tools pointed at a custom provider (e.g. claude on a z.ai-compatible endpoint) are not overridden with an invalid model.
  - **Settings > Agents:** add and remove models per tool. Model ids are slugified into pool ids while the exact id is passed to `--model`, so ids like `glm-5.2[1m]` work.
  - **codex discovery:** a "Discover models" action calls `codex app-server model/list` and seeds codex's real account models instead of hardcoding ids.
  - **Default model lists** seeded per tool (Anthropic set for claude and kiro, grok coding set), each with a no-arg default plus named models.
  - **Routing fix:** the runner now uses the exact pool the router chose (no-arg default or an explicit pin) instead of re-optimizing, so the launched command matches the routing decision (and pins take effect).
  - **Failure reporting:** codex `turn.failed` / `type:error` and grok `type:error` events are surfaced as the blocked reason instead of the generic "exited with code 1".

### Patch Changes

- fd58ae8: Replace not-found string matching in detached-turn cleanup with typed errors.

  - Introduces `EntityNotFoundError` (`src/core/tasks/errors.ts`), thrown by the task/run store instead of `new Error("... not found: ...")`. It carries `kind: "task" | "run"` and `id` and keeps `.message` byte-identical, so existing `.message` readers and tests are unaffected.
  - The detached-turn cleanup in `src/daemon/agent-turn.ts` now swallows these via `instanceof EntityNotFoundError` instead of comparing `updateErr.message` strings, so a future wording change can no longer silently re-enable the crash that `0ca3b1e` suppressed.
  - Converts all task/run not-found throw sites in the store layer (`runs.ts`, `tasks.ts`, `repo-binding.ts`, `workflow-revert.ts`) and the `read_task` MCP tool for consistency. HTTP route 404 response strings are unchanged.

## 0.5.0

### Minor Changes

- b3ec40d: Project-scoped jobs schema and migrate the harness guidance sweep out of global scope.

  - New machine-checkable schema for project-scoped jobs (`ProjectJobDefinition` + `PROJECT_JOB_JSON_SCHEMA` + `validateProjectJobDefinition`) so any user or agent can author and validate custom jobs scoped to their own project. The harness guidance sweep is the reference instance the schema is derived from.
  - Two MCP tools: `validate_project_job` (pure schema check) and `define_project_job` (validate then register for a project). Custom jobs without a built-in handler run as agent turns driven by their `instructions`.
  - The harness guidance sweep moves from a global default job to a project-scoped job owned by the harness project (the mission-control repo). It seeds only when an onboarded project's `package.json` name is `@vladbutacu/mission-control`, so a public install no longer spends every user's tokens improving a single repo. Roll-forward only: no backward-compatible global alias; stored globals are auto-pruned on next load.

## 0.4.1

### Patch Changes

- 1209652: Catch handler throws in `runAutonomyJob` so one flaky job never aborts the daemon tick.

  - `runAutonomyJob` now wraps `await handler(root)` in try/catch: a throwing handler (e.g. a transient ClickUp `fetch failed` / ETIMEDOUT) produces a blocked `AutonomyRunResult` naming the error and still records it via `updateJobRun`. The run is marked blocked and `nextRunAt` advances, instead of escaping to `tickAutonomy`'s `onError` and skipping the recording.
  - Defense-in-depth in `clickup-ticket-sync`: the two previously unguarded `createClickUpComment` POST sites (pickup and completion comments) now defer transient transport failures, leaving the posted flag false so the next polling interval retries. Mirrors the existing `listClickUpTaskComments` defer pattern. `createClickUpComment` stays single-attempt to avoid duplicate comments.

## 0.4.0

### Minor Changes

- c2cebbe: Agent extensions: discover, install, and inject extensions across Claude, Codex, Cursor, and Kiro.

  - Discovery scans each agent's on-disk extension locations and live-merges the results with a persisted registry.
  - Per-tool extensions surface in Settings > Agents and in the workflow step editor via the ExtensionPicker.
  - The enabled set is injected into each agent's worktree manifest at launch.
  - Install, uninstall, and discover endpoints under `/api/agent-config/extensions`.

- c2cebbe: Project paths are now repointable, and the merge-status sweep resolves from the stored PR URL instead of the local checkout.

  - `PATCH /api/projects/:id` accepts `repoPath` and cascades the change onto the project's existing tasks (`repoPath` + `targets`), keyed by `projectId`. Settings exposes a per-project Repoint action via the folder picker.
  - `getMergeRequestState` derives the PR identity from the stored merge-request URL first, with the local checkout as fallback, so a moved repo no longer reports `unknown`.
  - Merge-status failures now surface a reason (no git remote, host mismatch, missing auth, forge API error, network error) instead of a bare `unknown`.

- 3f97250: Agentic per-project quality-gate generation during onboarding.

  Onboarding now gathers project intel and emits a project-specific quality-gate config instead of relying on a single one-size-fits-all detection routine.

  - Deterministic intel gathering (`gatherProjectIntel`): scans `pyproject.toml`, `package.json`, `Makefile`, lockfiles, build/test/lint docs, and CI workflows, returning structured evidence (markers, declared scripts/targets, Python tooling, doc and CI commands). Pure and tool-agnostic; never assumes a stack.
  - Agent-driven generation (`generateProjectQualityGate`): a read-only plan turn curates the intel into a tool-agnostic config (category, command, working directory, required, evidence). Mirrors the quick-starts onboarding lifecycle.
  - No generic fallback: every check must cite concrete repo evidence. A `ready` config with no evidence-backed checks is rejected; insufficient evidence yields an explicit `incomplete` state with `needsResolution`. If the agent fails, a deterministic synthesis rebuilds the config from the gathered evidence (or `incomplete` when none exists). A generic gate is never substituted.
  - Project-aware check planner (`planProjectChecks` / `runProjectChecks`): a project's generated gate drives the gate when `ready`, taking precedence over generic `package.json`/`Makefile` detection. Explicit `.harness/checks.yml` still wins as an operator override, and harness-level tasks (no project) are unaffected.
  - API: `GET /projects/:id/quality-gate` and `POST /projects/:id/quality-gate/regenerate`.

## 0.3.0

### Minor Changes

- acdc7a9: Graceful shutdown via two independent entry points.

  - CLI: `mission-control stop` asks the running server to shut down (`POST /api/shutdown`), reading its pid/port from a runtime state file. Reports clear outcomes for stopped, not-running, and unreachable states, and cleans up stale state from a crashed server.
  - UI: a Shut down Mission Control control under System → Maintenance → Power, gated behind a confirmation modal that warns all running processes will be terminated and the UI will be unavailable until a terminal restart.
  - Shared graceful path: every entry point (Ctrl+C, UI button, `mission-control stop`) terminates all in-flight agent processes, stops the daemon, closes the HTTP server, then exits.

## 0.2.0

### Minor Changes

- b4e7ff3: Add an npm update pill in the header next to the Mission Control title. It compares the installed version against the npm registry latest and renders only when behind. Clicking Update offers two modes: update now (stops active work, installs, and restarts) or update when idle (installs and restarts on the next idle transition). A detached updater performs the global install and re-launches the server, with a safe degrade so a failed install never leaves the app dead.

### Patch Changes

- 1c95439: Surface Kiro ACP rate-limit details in blocked run diagnostics instead of showing only "Internal error".

## 0.1.3

### Patch Changes

- 4837654: Intake classification reliability and failed-intake recovery.

  - Tolerant parsing: the intake classifier now accepts fenced or prose-wrapped JSON, so a model preamble no longer fails ticket creation with "Response must be a single JSON object".
  - Non-planning classifier: intake runs in a read-only `classify` mode instead of the agent's planning mode, which previously forced a planning document (the root cause of the invalid-output failures) and duplicated the workflow's own planning step. Classification drops from multi-minute planning sessions to seconds.
  - Failed-intake recovery: failed intake requests now stay visible in the project intake panel with their original text and a Retry button that re-classifies the same message in place (`POST /projects/:id/intake/queue/:itemId/retry`).

## 0.1.2

### Patch Changes

- 2111ac3: ClickUp ticket sync now retries transient transport failures (e.g. `read ETIMEDOUT`) with bounded backoff, and defers a single task whose comment fetch fails transiently to the next polling interval instead of aborting the whole autonomy tick with an unhandled `fetch failed`. Retry applies only to idempotent reads and status updates; comment creation is a single-attempt POST so a read timeout after ClickUp accepts it cannot post duplicate pickup/completion comments.
- 26c1318: Ensure timed-out review hooks terminate their full process tree instead of leaving child commands running.

All notable changes to Mission Control are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-06-24

First public release.

### Added

- Local-first control panel for running AI coding agents (Claude, Codex, Grok, OpenCode, ACP) with a live multi-agent view, durable memory, and policy-enforced boundaries.
- gbrain memory MCP server: search, index, and auto-capture wiki pages, with a personal wiki layer and generated indexes.
- Autonomy jobs: tech-debt sweep, quality gates, and proposal drafting, backed by a persistent tech-debt ledger.
- GitHub and GitLab connectors for opening PRs and MRs from workflow steps.
- Cross-platform support: file-backed encrypted-at-rest secret vault off macOS, Windows-safe login-shell resolver, and a platform-standard `HARNESS_ROOT`.
- `npm start` and the `mission-control` bin work on macOS, Linux, and Windows; distributed as `@vladbutacu/mission-control` on npm.
- Onboarding in the README: install instructions, prerequisites, and a "Your first run" walkthrough.
- CI gate (lint, typecheck, tests, knip, build) on Ubuntu and macOS across Node 20, 22, and 24.
