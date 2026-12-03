# Rust migration inventory

This is the first part of [issue #36](https://github.com/vladbutacu/mission-control/issues/36). It records what `src/core` does, who calls it, what it writes, and what a Rust port would have to keep. It also records what the bench in `scripts/bench/` measured on a fixed fixture. It is a map and a set of measurements, not a plan to port.

Facts come from `origin/main` at `c99e789`, the bench runs below, and the history spike in [PR #49](https://github.com/vladbutacu/mission-control/pull/49) (`docs/decisions/0005-rust-history-subprocess.md`). `cargo` is not installed on the host that produced the bench numbers. The spike numbers come from that PR.

## What the numbers say

- The history spike is a no-go. A Rust executable behind the Node adapter was 1.9x to 4.1x slower than the TypeScript page scan (TypeScript median 1.3 to 6.3 ms, Rust 5.1 to 13.1 ms). Spawning the process alone costs 3 to 4 ms, more than a whole TypeScript page.
- By these numbers nothing passes 50 ms warm. The slowest warm calls are the run-event read of 20,000 lines (12 to 25 ms), the 16-segment history scan (7 to 9 ms) and the task list of 200 tasks (7 to 16 ms). A history page is 1 to 2 ms warm and 3 ms in a new process once the index exists.
- Two costs pass 50 ms, both once per process or per change: the first history index build on 10,240 events (59 to 115 ms, and it is a write) and the first task list in a new process (67 to 119 ms).
- Starting a Node process costs about 115 ms on the bench host before any of our code runs.

## Scope of the guideline

The owner guideline is `BOOTSTRAP.md`, a pattern for Rust compiled to Wasm and run in a browser Web Worker. Mission Control is a Node server that would call a native executable, so most of it does not apply: there is no `wasm-bindgen`, no worker, no `tsify`, and no size-tuned `opt-level = "z"`. Three rules carry over.

- Profile before porting. Port only what costs more than about 50 to 100 ms. This is the bar used throughout this document.
- Batch calls across the boundary. One call per page or per batch, never one per event.
- Send compact, typed payloads instead of large loose JSON.

A browser Wasm case exists in one place only. `src/ui` imports a small set of pure functions from `src/core` (listed per area below). A Rust port of those functions would have to compile to Wasm, or the TypeScript copy would stay. None of them is slow, and no area has a measured Wasm case.

## Supported platforms

| Item | Value | Source |
|---|---|---|
| Node | 20 or newer for the packaged server | `package.json` `engines`, `bin/mc.js`, `scripts/check-node.mjs` |
| npm | 10 or newer | `package.json` `engines` |
| Node used for development and CI | 22 (`.nvmrc`, `ci.yml`); release job uses 24 | `.nvmrc`, `.github/workflows` |
| Runtime state, macOS | `~/Library/Application Support/mission-control` | `computeDefaultHarnessRoot` |
| Runtime state, Windows | `%APPDATA%\mission-control`, else `~/AppData/Roaming/mission-control` | `computeDefaultHarnessRoot` |
| Runtime state, Linux and other POSIX | `$XDG_DATA_HOME/mission-control`, else `~/.local/share/mission-control` | `computeDefaultHarnessRoot` |
| Existing native dependency | `node-pty`, built by `postinstall` (`scripts/ensure-node-pty.mjs`) | `package.json` |

So the platform list for "each supported platform" is macOS, Windows and Linux, on the architectures Node 20+ and `node-pty` support. No file in the repo names architectures. That is a gap for round 2.

Two findings from running the source on the bench host (Node 26.13.1):

- `npm run run:server` fails there. The script passes `--experimental-transform-types`, which Node 26 rejects (`bad option`). Without it, `src/runtime/steering.ts` fails on a TypeScript parameter property. The packaged server (`dist/server.js`) is unaffected. The bench therefore bundles with esbuild, as `scripts/build-server.mjs` does.
- `engines` says Node 20, but running from source needs Node 22.6 or newer. Only the packaged install works on 20.

## Durable state layout

All paths are under the harness root. The state lives outside the checkout, so a bad write touches the operator's real data.

| Path | Format | Written by |
|---|---|---|
| `data/state/tasks.json` | JSON array, whole file rewritten under a lock | `core/tasks/store.ts` |
| `data/state/runs.json`, `data/state/projects/<id>/runs.json` | JSON array | `core/tasks/runs.ts` |
| `data/state/history-events.json` | `{version:1, events[]}`, sorted newest first | `core/tasks/history.ts`, `review-inbox.ts` |
| `data/state/history-index.json`, `data/state/history-index/*.json` | rebuildable index, 256-event segments | `core/tasks/history-index.ts` |
| `data/state/history-reads.json`, `*-outbox.json` | JSON, replayed after a crash | `review-inbox.ts`, `history.ts` |
| `data/runs/<runId>/events.ndjson` | one JSON event per line, `seq` is the replay offset | `core/runs/events.ts` (append) |
| `data/runs/<runId>/{log.txt,prompt.md,summary.md}` | text | `daemon/agent-turn.ts`, `daemon/turn-completion.ts`, `autonomy/agent-run.ts` |
| `data/state/projects.json`, `data/state/projects/<id>/*.json` | JSON (project, quick starts, quality gate, autonomy jobs, tech debt, review marks, memory index) | `core/projects/*`, `autonomy/handlers/*`, `memory/index.ts` |
| `data/state/settings.json` | JSON | `core/settings.ts` |
| `data/state/agent-config.json`, `stage-agents.json`, `stage-model-pools.json`, `usage-snapshots.json`, `agent-extensions.json`, `provider-conditions.json` | JSON | `core/agents/*` |
| `data/state/connectors.json`, `connector-tokens.json`, `clickup-sync.json` | JSON; tokens are excluded from backups | `connectors/*` |
| `data/state/intake-session.json`, `intake-sessions/` | JSON | `core/intake/session.ts` |
| `data/state/attachments/index.json`, `attachments/files/<id>` | JSON index plus blobs | `core/attachments/store.ts` |
| `data/state/operational-errors.json` | JSON | `core/operations/error-ledger.ts` |
| `data/state/runtime-assets-manifest.json`, `runtime-asset-backups/` | JSON plus copies | `core/bootstrap/runtime-assets/*` |
| `data/state/autonomy-jobs.json`, `autonomy-runs.json`, `tech-debt.json`, `evolution-reviewed.json` | JSON | `autonomy/*` |
| `data/state/backup-schedule.json`, `.backup-exclusive.lock`, `.backup-schedule.lock` | JSON and lock files | `core/backup/*` |
| `data/state/server.json` | server pid and port | `server/control.ts` |
| `data/state/worktrees/<short>`, `scratch/<short>` | git worktrees and scratch dirs | `core/worktrees/*` |
| `data/memory/pages`, `data/state/projects/<id>/memory/pages` | Markdown memory pages | `memory/store.ts` |
| `data/state/mcp-audit` | MCP audit log (excluded from backups) | `mcp/gbrain-server.ts` |
| `kernel/`, `skills/<id>/SKILL.md`, `workflows/*.yml` | Markdown and YAML, edited by the operator | `core/bootstrap`, `core/catalog`, `server/routes` |
| `<root>/.mission-control/update-status.json` | JSON | `core/system/update.ts` |
| Backup archive | binary, magic `MCBK0001`, manifest plus file chunks | `core/backup/archive.ts` |

Write protocol today, in `core/infra/fs.ts`:

- `writeJsonFile` writes a temp file and renames it, so a reader never sees a half-written file.
- `updateJsonFile` takes a per-file lock file (`wx` create, 100 tries, 25 ms apart, stale after 30 s), reads, applies the change, writes, releases.
- Any Rust writer would have to follow the same lock protocol, or TypeScript must hold the lock. This is why the first spike is read-only.

Processes that touch the root: the server (which also runs the daemon loop and the autonomy jobs in-process), the `backup` CLI (`src/server/backup-cli`), and the stdio MCP server `src/mcp/gbrain-server.ts`. Agent CLIs run as child processes and write only inside their run directory and worktree.

## Core inventory

LOC counts are `.ts` lines under each directory at `c99e789`. Callers are the importing directories outside the area, counted as files by grep, so treat the numbers as approximate (`tests` is the number of test files that import it). Verdicts: TS (stays TypeScript) and "Unmeasured" (stays TypeScript until a profile says otherwise; the bench did not run it). No area has a Rust verdict, because no measured port has won.

| Area | LOC | Callers | Durable files and writer | Verdict and reason |
|---|---|---|---|---|
| `tasks` | 3,331 | about: server routes (12), autonomy handlers (9), connectors, memory, runtime, daemon step handlers, UI (3), tests (72) | `tasks.json`, `runs.json`, history files; writer is `store.ts`, `runs.ts`, `history.ts` under file locks | TS. The history query spike is a no-go (see above). The task store has the most callers and tests and a single writer (the server), and nothing measured says it needs a port; the first task list in a new process costs 67 to 119 ms for 200 tasks. `review-identity` and `steering-types` are imported by the UI. |
| `runs` | 1,231 | about: UI (9), server routes (3), runners (3), tests (7) | `events.ndjson` (append, `seq` counters in memory) | TS. Measured: the 20,000-line read is 12 to 25 ms warm, below the bar. The read side (`readRunEvents`, `streamRunEvents`, usage aggregate) is the cleanest read-only port if a profile ever asks for one. The append side keeps an in-memory `seq` counter and an SSE emitter, which stay in the server. `activity`, `routing-decision`, `usage-aggregate` are imported by the UI. |
| `workflows` | 2,285 | about: server routes (8), UI (8), daemon (2), tests (42) | `workflows/*.yml` (operator copy), bundled copy in the package; writer is the routes and `serialize.ts` | Unmeasured, TS until a profile says otherwise. Pure graph, validation and step-contract logic is portable, but `types`, `review-policy` and `planning-message` are used by the UI. YAML round-trip must stay byte-stable for operator edits. |
| `projects` | 2,766 | about: autonomy handlers (7), daemon (5), server routes (3), MCP tools (2), memory (2), tests (26) | `projects.json`, `projects/<id>/*.json`; writers are `registry.ts`, `quality-gate.ts`, `quickstarts.ts`, `scoped-autonomy.ts` | TS. Mostly shells out to git and project tools (`project-checks`, `intel-docs-ci`, `folder-picker`) and reads repositories. Little CPU work. |
| `agents` | 7,248 | about: UI (29), server routes (8), terminal, tests (55) | `agent-config.json`, `stage-*.json`, `usage-snapshots.json`, `agent-extensions.json`, `provider-conditions.json`; also writes other tools' files (`.claude/settings.local.json`, Kiro and Cursor manifests) | TS. Detects and launches third-party CLIs, reads their configs, calls provider usage APIs. The UI imports its types and preference helpers (`config/types`, `config/preferences`, `config/capabilities`), more than any other area. |
| `bootstrap` | 2,231 | server routes (5), `server/index`, scripts, tests (110) | seeds `data/state/*.json`, `kernel/`, `skills/`; `runtime-assets/*` writes the manifest and backups; legacy-root copy | TS. Runs once at start, mostly file seeding. Every test uses `ensureHarnessRepository`, so changing it is wide. |
| `backup` | 1,368 | server routes (2), backup CLI, tests (3) | `MCBK0001` archive, `backup-schedule.json`, lock files | Unmeasured, TS until a profile says otherwise. Hashing and chunked binary I/O look CPU-shaped, but the bench did not run backup. The archive format and lock reclaim are safety-critical and need recovery proof before any change. |
| `inventory` | 869 | scripts, tests (4) | reads state files; hashes and redacts; `collect.ts` writes its report to `outPath` | Unmeasured, TS until a profile says otherwise. One caller, hash-heavy on paper, not run by the bench. |
| `baseline` | 1,380 | `scripts/baseline-report.mjs`, tests (2) | writes report files to `--out` | TS. Measures task outcomes, not speed. Not related to `scripts/bench/`. |
| `evals` | 670 | scripts, tests (3) | reads eval corpus | TS. Fixtures and schema for replay. |
| `infra` | 690 | autonomy handlers (4), server, terminal, tests (19) | `fs.ts` lock and atomic write; `state-bus.ts` in-memory events | Unmeasured, TS until a profile says otherwise. If any writer ever moves, the lock needs a written protocol first. The file lock is the one-writer rule for every JSON record. Rust must match it exactly before it writes anything. `state-bus` is in-process and stays TS. |
| `paths` | 609 | server routes (2), ACP runner, memory | none (reads `tasks.json`) | Unmeasured, TS until a profile says otherwise. `containedPath` is the security check used everywhere; any copy needs a shared test table. |
| `worktrees` | 929 | daemon (6), tests (10) | `worktrees/`, `scratch/` | TS. Git subprocess work. |
| `merge-request` | 1,550 | UI (3), daemon (2), tests (7) | none of its own; state sits on the task | TS. Calls `gh` and `glab`. `review-lifecycle` is imported by the UI. |
| `review` | 1,874 | daemon (5), MCP tools, tests (9) | none of its own | TS. Runs checks and hooks as subprocesses. |
| `intake` | 1,233 | server routes (3), tests (3) | `intake-session.json`, `intake-sessions/` | TS. Drives an agent session. |
| `prompts` | 369 | UI (1), daemon (2), tests (3) | none | TS. Pure strings, three functions used by the UI (`plan-approval`, `plan-refinement`). |
| `catalog` | 358 | UI (5), MCP tools, server routes, tests (5) | reads and writes `skills/<id>/SKILL.md` | TS. Grouping helpers are imported by the UI. |
| `attachments` | 309 | about: server routes (2), daemon, runtime, autonomy, `core/types`, tests (6) | `attachments/index.json`, blobs | Unmeasured, TS until a profile says otherwise. Small store, simple format. |
| `proposals` | 190 | MCP tools, autonomy, memory, tests (5) | none (creates tickets through tasks) | TS. |
| `operations` | 147 | error triage, tests (2) | `operational-errors.json` | Unmeasured, TS until a profile says otherwise. |
| `editors` | 193 | server routes (3), tests (1) | none | TS. Launches desktop editors. |
| `system` | 365 | server routes (1), tests (4) | `.mission-control/update-status.json` | TS. Version check and updater. |
| `core/settings.ts`, `core/types.ts` | 582 | everywhere, UI (9) | `settings.json` | TS. Shared types. The UI imports them, so a Rust copy would be generated from a schema, not hand-kept. |

### Neighbours outside `src/core`

| Area | LOC | Role | Verdict |
|---|---|---|---|
| `src/daemon` | 3,828 | Step processor loop, in-process with the server. Spawns turns, writes run files. | TS. Orchestrates agent subprocesses. |
| `src/runners` | 1,941 | Spawn and talk to agent CLIs (headless, interactive, ACP). | TS. Process and stream handling for third-party tools. |
| `src/runtime` | 341 | Sessions, steering, task execution glue. | TS. |
| `src/server` | 4,518 | Express routes, SSE, `server.json`, backup CLI. | TS. Transport adapter that must keep its HTTP contract. |
| `src/mcp` | 1,022 | stdio MCP server and tools. | TS. Transport adapter. |
| `src/autonomy` | 2,507 | Scheduled jobs and handlers. | TS. Calls agents. |
| `src/memory` | 1,105 | Memory store and index. | Unmeasured, TS until a profile says otherwise. |
| `src/connectors` | 1,702 | Provider clients, token vault, ClickUp sync. | TS. Network and OS keychain. |
| `src/terminal` | 984 | `node-pty` sessions. | TS. Native addon already. |
| `src/ui` | 21,306 | Preact app. | TS. Only consumer of the shared pure helpers named above. |

### Browser and Wasm cases per area

- `agents`, `workflows`, `runs`, `merge-request`, `prompts`, `catalog`, `settings`, `types`, `tasks/review-identity`: the UI imports small pure functions from each (usage grouping, plan gates, effort levels, workflow types). They are cheap and run on user input. No measurement suggests a Wasm port. If the Rust side ever owns the same rule, keep the TypeScript copy for the UI and test both against one table.
- Every other area: no browser use, so no Wasm case.

## Measurements

### How to run

```
node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/bench/run.ts [--runs 10] [--repeats 30] [--seed 1] [--segments 40] [--out results.md]
```

The bench is local only and is not part of CI. It:

- creates every root itself with `mkdtemp` under the OS temp dir, runs `ensureHarnessRepository` on it, and writes a marker file;
- refuses any root without that marker, any root outside the temp dir, and the operator's `HARNESS_ROOT` and default root;
- runs measured code in child processes with a clean environment (`HARNESS_ROOT` blank, and `HARNESS_DETECT_HOME` set to the bench root for the server case so agent detection stays out of the operator's home), kills a server that fails to start, and removes its roots when it finishes;
- bundles the measured code with esbuild into `tmp/bench-bundle` (ignored by git), so it runs on Node 20 and later without type-stripping flags.

Fixture generator (`scripts/bench/fixture.ts`): seeded; sets event count (or segment count, 256 events each), tie group size (events sharing one `eventTime`), and the share of ids with non-ASCII letters and mixed case. The same seed gives the same bytes. The runs below use:

| Fixture | Events | Ties | Non-ASCII ids |
|---|---|---|---|
| empty | 0 | none | none |
| tied | 2,000 | 10 events per time, ids differ only by case or accent (`a, B, b, A, é, E, e, É`) | 20% (unused in tie ids) |
| multi-segment | 10,240 (40 segments) | none | 10% |

Other fixtures: 200 tasks made through `createTask`, and one run with 20,000 `events.ndjson` lines.

Method:

- Latency uses `performance.now()` inside the child process. "Cold" is the first call in a new process. "Warm" is 30 repeat calls after it in the same process. Each case runs 10 new processes, so cold has n = 10 and warm has n = 300. Median and p95 use nearest rank.
- "no index" means the history index file does not exist, so the first call rebuilds it. "index built" means a throwaway process built it first.
- Peak RSS for operations is `process.resourceUsage().maxRSS` in the child (kilobytes; checked once against `/usr/bin/time -l` for the import case: 54.6 MB against 54.9 MB). Peak RSS for the server is the `maximum resident set size` from `/usr/bin/time -l` (`-v` on Linux).
- "Startup" is wall time from spawn to exit for an empty script and for a script that imports the history, task and run modules, and, for the server, spawn to the "Mission Control running at" line with autonomy off.
- The 16-segment scan is a history query with a search term that matches nothing, so it walks the 16-segment cap.

### Results

Machine: Apple M1 Pro, 10 cores, 32 GB, macOS (Darwin 27.2.0), Node 26.13.1. Four full runs with seed 1. Times are milliseconds.

#### Process startup

| case | n | median ms | p95 ms | peak RSS MB | median range, 4 runs |
|---|---|---|---|---|---|
| node, empty script | 10 | 124.6 | 129.6 | - | 115.8 to 127.5 |
| node + core history/tasks/runs imports | 10 | 159.1 | 166.4 | 55.2 | 145.3 to 162.4 |
| server: spawn to "running at" line (autonomy off) | 5 | 431.4 | 483.9 | 83.5 | 366.9 to 466.2 |

#### First call in a new process (cold)

| operation | n | median ms | p95 ms | peak RSS MB | median range, 4 runs |
|---|---|---|---|---|---|
| history empty, no index | 10 | 5.63 | 6.42 | 54.7 | 4.33 to 5.63 |
| history empty, index built | 10 | 3.06 | 4.37 | 54.6 | 2.35 to 3.06 |
| history tied (2000 events, 10 per time), no index | 10 | 28.0 | 34.0 | 68.2 | - |
| history tied (2000 events, 10 per time), index built | 10 | 4.03 | 11.1 | 56.4 | - |
| history multi-segment (10240 events), no index | 10 | 78.5 | 94.1 | 94.1 | 59.3 to 115.3 |
| history multi-segment (10240 events), index built | 10 | 4.00 | 5.16 | 56.4 | 2.91 to 4.00 |
| history multi-segment, 16-segment scan, index built | 10 | 12.0 | 14.4 | 69.8 | 10.0 to 12.0 |
| task list (200 tasks) | 10 | 74.6 | 85.0 | 67.6 | 66.5 to 118.5 |
| run events read (20000 lines) | 10 | 15.4 | 19.8 | 167.0 | 14.5 to 26.3 |

#### Repeat calls in one process (warm)

| operation | n | median ms | p95 ms | median range, 4 runs |
|---|---|---|---|---|
| history empty, index built | 300 | 1.32 | 1.86 | 0.94 to 1.32 |
| history tied (2000 events, 10 per time), index built | 300 | 1.72 | 2.95 | - |
| history multi-segment (10240 events), index built | 300 | 1.87 | 2.72 | 1.21 to 1.87 |
| history multi-segment, 16-segment scan, index built | 300 | 8.43 | 9.99 | 7.13 to 8.43 |
| task list (200 tasks) | 300 | 7.88 | 9.97 | 7.46 to 15.7 |
| run events read (20000 lines) | 300 | 12.9 | 16.0 | 12.1 to 24.6 |

Medians and p95 are from the latest run. The range column gives the lowest and highest median over four runs (the tied rows have one run, because the fixture's ids changed). The host was shared with other sessions throughout (load average 22 to 128 on 10 cores, read with `uptime`). History rows with an index, startup and peak RSS stay within about 25% across runs. The index build, the task list and the run-event read vary up to 2x. Read those as the right size within 2x, and repeat on an idle machine before quoting them.

### Reading the results

- Process start dominates small queries. A history page is 1 to 3 ms of work after about 115 ms of Node start, and about 30 ms more to load the modules.
- The history index build is the only history cost that grows with the data: about 22 to 24 ms at 2,000 events and 59 to 115 ms at 10,240. It happens once per change to `history-events.json`, and it is a write.
- A query does not scale with total events once the index exists. It walks at most 16 segments of 256 events.
- A large `events.ndjson` read is the biggest memory case: about 166 MB peak for 20,000 lines in one `readFile` plus parse. `streamRunEvents` already exists for bounded-memory callers.

## Parity risks any port must carry

These come from the TypeScript code and decide whether a port can match it exactly.

- Known bug on `main`: history paging skips events when ids differ only by case. The index sorts with `localeCompare` (`history-index.ts`), and the cursor checks compare UTF-16 code units (`history.ts`). Four events at one time with ids `a, B, b, A` return one event when paged by one. Tracked in [issue #51](https://github.com/vladbutacu/mission-control/issues/51). The bench's tied fixture uses ids of this shape (`caseVariantTieIds`) so a fix can be checked against it.
- Filters use `toLocaleLowerCase` and `includes`, which follow the process locale. A Rust copy follows Unicode default rules.
- The change fingerprint is `ino:size:mtimeMs:ctimeMs` from Node `stat`. Rust cannot reproduce the string. It stays TS-owned, or the format changes, which needs recovery proof first.
- `listOperationalHistory` first calls `syncOperationalHistoryIndex`, which writes. A Rust query must leave the sync in TypeScript or become a writer.
- The filters, search, cursor, page size and the 16-segment cap with its synthetic `nextCursor` all live in `history.ts`, not in the index file.

## Migration order

1. History query as a read-only subprocess: done, no-go ([PR #49](https://github.com/vladbutacu/mission-control/pull/49)). TypeScript stays.
2. No other area has a measured win, so there is no next port. A candidate needs a profile on this bench first. The areas marked "Unmeasured" (`inventory`, `backup`, `infra`, `paths`, `attachments`, `operations`, `workflows`, `memory`) can be added to the bench one at a time. Port only what exceeds about 50 to 100 ms.
3. If a profile does justify a port, these prerequisites apply:
   - A written spec of the lock and atomic write protocol in `infra/fs.ts`, with a conformance test run against both implementations, before any Rust writer.
   - One writer per durable record, moved one store at a time.
   - Recovery proof before any durable format changes.
4. Everything marked TS stays.

The direction for round 2 is the owner's decision and is not chosen here.

## Round 2 gaps

These apply only if a port with a measured win is chosen. Without one, none of them is needed.

- OS matrix. CI has one Ubuntu lane. "Each supported platform" needs macOS and Windows jobs, and an architecture list.
- Native binary distribution with a TypeScript fallback. `package.json` ships `src`, `dist`, `bin` and `scripts` only. Options are per-platform optional dependencies or a download step. The existing `postinstall` already builds `node-pty`, and `scripts/packed-package-smoke.mjs` installs with `--ignore-scripts` on one platform. A missing or broken binary must fall back to the TypeScript path and never break history.
- Release provenance. `release.yml` publishes with provenance from one job. Prebuilt binaries per platform need their own build, signing and provenance.
- Agreement. The owner or conductor signs off this inventory before any of the above starts.
- Process rules for a subprocess port: read-only file access, root passed as an argument and not read from `HARNESS_ROOT`, a timeout, a stderr cap, bounded output, cancellation through `AbortSignal`, and a test for each.
