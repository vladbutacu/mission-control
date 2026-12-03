# File lock and atomic write protocol

Status: describes today's behaviour of `src/core/infra/fs.ts` (commit c99e789). It changes no behaviour. Part of [#36](https://github.com/vladbutacu/mission-control/issues/36).

Mission Control keeps its state in JSON files under the harness root. Several processes write them: the Node server, the daemon, CLI commands, and later the Axum server (Rust). Writers agree on one lock file and one write method. This page states both, so another implementation can share the files with the TypeScript one.

The key words MUST and MAY are used in their usual sense. `fs.ts` is the normative source. Where this page and `fs.ts` disagree, `fs.ts` wins and this page has a bug.

The conformance suite is `tests/fs-protocol-infra.test.ts` and `tests/fs-protocol-crash-infra.test.ts`. It runs each implementation through child processes (see [Running the suite](#running-the-suite)).

## Terms

- Record: one JSON file, for example `data/state/tasks.json`.
- Record path: its path inside the root. Every path MUST resolve inside the root. A path that escapes it is an error before any disk access (`Path must stay inside <root>: <path>`).
- Holder: a process that owns the lock for a record.

## Lock

### File

The lock for a record is the file `<record path>.lock`, in the same directory. Example: `data/state/tasks.json.lock`.

Contents, written in one `writeFile` call:

```
{"pid":4242,"acquiredAt":1764800000000,"owner":"4242.1764800000000.k3j9x2"}\n
```

| Field | Type | Meaning |
| --- | --- | --- |
| `pid` | number | Process id of the holder. |
| `acquiredAt` | number | `Date.now()` at acquisition, milliseconds since the epoch. |
| `owner` | string | `<pid>.<Date.now()>.<random base-36>`. Unique per acquisition. Only equality is checked, so another implementation MAY use another unique string. |

The key order is `pid`, `acquiredAt`, `owner`, with no spaces and one trailing newline. A reader MUST NOT depend on the order. A lock is readable only if `pid` and `acquiredAt` are numbers. An `owner` that is not a string counts as absent.

### Acquire

Repeat up to `maxAttempts` times (default 100):

1. Create the parent directory if it is missing.
2. Create the lock file with the exclusive flag (`wx`, which is `O_CREAT | O_EXCL`) and write the metadata. Success: the caller is the holder.
3. On any error other than `EEXIST`, fail with that error.
4. On `EEXIST`, run the stale rule below. If it removed the lock, go to step 1 at once, without sleeping. Otherwise sleep `retryDelayMs` (default 25) and go to step 1.

After the last attempt, fail with `Timed out acquiring lock for <lock path>`. With the defaults a waiter gives up after about 2.5 s. A lock that is alive and fresh is never taken, so a waiter can time out long before a lock turns stale.

The lock is not reentrant. A holder that asks for the lock on the same record waits for itself and times out. Locks on different records nest. For example, a task update takes the tasks lock, then the review outbox lock, then the history events lock. This page gives no full lock order; before moving a record, trace the locks its updater and hook take.

### Stale rule

Applied by a waiter after `EEXIST`. Let `staleMs` be 30,000.

| Lock file state | Action |
| --- | --- |
| Readable, and `now - acquiredAt > staleMs` | Remove it. |
| Readable, and `pid` is not alive | Remove it. |
| Readable, younger than `staleMs`, `pid` alive | Keep it. Wait. |
| Unreadable (missing, empty, not JSON, wrong field types), and the file's mtime is older than `staleMs` | Remove it. |
| Unreadable, and the mtime is `staleMs` old or less | Keep it. Wait. |
| Unreadable because the file is gone | Treat as removed. Retry at once. |

Pid liveness is advisory. It can shorten the wait for a dead holder, and it can be wrong: a reused pid makes a dead holder look alive, and on Windows `kill 0` does not mean the same thing. The age rule is the real bound. Liveness check: `process.kill(pid, 0)` succeeds, or fails with `EPERM`.

A holder that works longer than 30 s inside the lock loses it to the next waiter. Operations under the lock MUST finish well under 30 s. The lock is never refreshed.

### The empty-lock window

Between the exclusive create and the metadata write, the lock file exists and reads back empty. This is why unreadable and fresh means keep. Removing it would take a live holder's lock and lose updates. An implementation that creates and then writes has the same window and MUST use the same rule. An implementation MAY close the window by writing the metadata to a temp file and moving it into place with a link or a rename that fails when the target exists. Readers still follow the unreadable rule.

### Release

After the operation, success or failure, the holder reads the lock file. If `owner` equals its own, it removes the lock. If not, it does nothing: another holder took over, and the lock is theirs. A missing or unreadable lock is left alone. The read and the removal are two steps, not one atomic step.

### Readers

A reader MAY read a record without the lock. Writes replace the whole file by rename, so a reader sees the old file or the new one, never a mix. `readJsonFileLocked(root, path, fallback, operation)` takes the lock, reads, and runs `operation` while holding it. It waits for an in-progress update and its hook. It is not always a pure read: `listTasks` and `listConnections` flush outboxes inside it (see [Side effects under the lock](#side-effects-under-the-lock)).

## Atomic write

`writeJsonFile(root, path, data)`:

1. Create the parent directory.
2. Write the bytes to a temp file next to the target (see below).
3. Rename the temp file over the target. On POSIX this replaces the target atomically.

### Temp name

`<record path>.<pid>.<Date.now()>.<random base-36>.tmp`, in the record's directory. Example: `tasks.json.4242.1764800000000.k3j9x2.tmp`. The pid is the writer's. The temp file is contained by the same root check as every other path.

Temp files are not cleaned up after a crash (see [Known gaps](#known-gaps)). A future sweeper can find them by this pattern and the pid.

### Byte format

The file content is the UTF-8 text of `JSON.stringify(data, null, 2) + "\n"`, with no byte-order mark. Other implementations MUST produce the same bytes, because file hashes and diffs depend on them. These points follow from `JSON.stringify` and are pinned by tests:

- Object keys keep insertion order, except that integer-like keys (`"1"`, `"2"`) come first in ascending order. A Rust map with `preserve_order` does not reproduce this by itself.
- Indent is two spaces. Empty objects and arrays print as `{}` and `[]`. Colon is followed by one space.
- Numbers print as in JavaScript: `1e21` becomes `1e+21`, `1e20` becomes `100000000000000000000`, `1e-7` stays `1e-7`, and `-0` becomes `0`.
- Non-ASCII text is written raw, including characters outside the BMP and U+2028. Only `"`, `\`, control characters below U+0020 and lone surrogates are escaped. Lone surrogates print as lowercase `\udXXX`.
- A value `JSON.stringify` drops (`undefined`, functions) is dropped. Other implementations get no such values, since their data comes from parsed JSON.

### Read

`readJsonFile(root, path, fallback)` returns the parsed file, or `fallback` if the file is missing, unreadable or not valid JSON. It does not tell the cases apart (see [Known gaps](#known-gaps)).

## Update

`updateJsonFileWithCommit(root, path, fallback, updater, afterCommit)`, and `updateJsonFile`, which passes a no-op hook:

1. Acquire the lock.
2. Read the record, or use `fallback`.
3. `next = updater(current)`. The updater MAY be async and MAY throw. If it throws, nothing is written and the lock is released.
4. Write `next` atomically.
5. Run `afterCommit(next)`, still holding the lock. If it throws, the record stays written, the error reaches the caller, and the lock is released.
6. Release the lock.

`afterCommit` runs after the data is durable and before any other writer can change it. Today's hooks flush outbox events into history and delete segment files that the committed index no longer lists. They do not emit state changes: callers do that after the update returns.

### Side effects under the lock

The hook is not the only code that runs under the lock. A record whose callers do any of these cannot move to another implementation until that implementation reproduces them:

- Updater: `mutateTasks` and the connector updaters flush the outbox before they change the record.
- Hook: the flushes and deletions in the table below.
- Locked read: `listTasks` (`src/core/tasks/store.ts`) and `listConnections` (`src/connectors/store.ts`) flush outboxes inside `readJsonFileLocked`, so even a read writes other records.

Users of the hook today:

| Caller | Record | What the hook does |
| --- | --- | --- |
| `src/core/tasks/store.ts` `mutateTasks` | `tasks.json` | Flushes review transitions and operational events to their outboxes and history. |
| `src/connectors/store.ts` `saveConnection`, `deleteConnection` | connectors file | Flushes connector events to operational history. |
| `src/core/tasks/history-index.ts` `syncOperationalHistoryIndex` | history index | Deletes segment files the committed index no longer lists. |

Every other caller of `updateJsonFile`, `withFileLock` or `readJsonFileLocked` uses no hook: `src/connectors/store.ts` (outbox), `src/core/tasks/history.ts`, `runs.ts`, `review-inbox.ts`, `src/core/settings.ts`, `src/core/agents/config/store.ts`, `usage-store.ts`, `extensions/store.ts`, `provider-conditions.ts`, `src/core/attachments/store.ts`, `src/memory/index.ts`, `src/mcp/tools/proposals.ts`, and `runtime-assets/mutation-lock.ts` (a bare `withFileLock` on the key `data/state/runtime-assets-mutation`, with no data file).

## What a crash does

| Event | Result |
| --- | --- |
| Process killed (SIGKILL, crash, OOM) while holding the lock | The record is intact: the old file, or the new one. The lock file stays. The next waiter removes it at once if the pid is dead, or after 30 s. |
| Process killed after the temp write and before the rename | The record is unchanged. The temp file stays on disk. |
| Power loss or kernel crash | Not survived. Neither the temp file nor the directory is synced, so the record can come back empty, old, or half-written. |

The suite checks the first two rows. Nothing checks power loss.

## Lock formats in the repository

Only `fs.ts` is normative. The others are out of scope until their domain moves to another implementation; a mover must first write that domain's protocol. The exclusive, schedule and restore locks also differ in behaviour: after one reclaim they fail at once and never wait in a retry loop.

| Lock | File | Content | Create | Stale rule | Release |
| --- | --- | --- | --- | --- | --- |
| `fs.ts` (normative) | `<record>.lock` | `{pid, acquiredAt, owner}` | `wx`, default mode | Age over 30 s, or pid dead; unreadable and mtime over 30 s | Remove if `owner` matches |
| Backup exclusive, `backup/coordination.ts` | `data/state/.backup-exclusive.lock` | `{pid, owner, startedAt}` (ISO string) | `wx`, mode 0600 | Pid dead, or unreadable and mtime over 30 s; removal runs under a loopback-port gate (`backup/lock-reclaim.ts`) and only if the content is unchanged | Remove if the file text contains `owner` |
| Backup writer lease, `backup/coordination.ts` | `data/state/.backup-writers/<pid>-<uuid>.json` | `{pid, operation, startedAt}` | `wx`, mode 0600 | Swept when the pid is dead, or unreadable and mtime over 30 s | Remove |
| Backup schedule, `backup/schedule.ts` | `data/state/.backup-schedule.lock` | `{pid, owner}` | `wx`, mode 0600 | Pid dead, or unreadable and mtime over 30 s; same gate | Remove if `owner` matches |
| Restore, `backup/archive.ts` | `<target>.restore.lock` | `{pid, owner}` | `wx`, mode 0600 | Pid dead, or unreadable and mtime over 30 s; same gate | Remove |

The backup lease matters to a writer in another language: every server request and several jobs hold a writer lease, and a backup waits for leases to drain. A writer that skips leases can be caught mid-write by a backup.

## Two writers during migration

While the Node server (TypeScript) and the Axum server (Rust) both exist, records move one kind at a time:

1. One owner per kind of record. A config value per kind says `ts` (Node server) or `rust` (Axum server); the default is `ts`. Only the owner writes. Both may read.
2. A change of owner takes effect on restart. There is no live switch.
3. A writer takes the same lock and the same temp-and-rename write as this page, and produces the same bytes.
4. A record whose updater, `afterCommit` hook or locked readers have side effects (see [Side effects under the lock](#side-effects-under-the-lock)) does not move until the other side has an equivalent for each.
5. A change of owner and a change of file format never ship together. The order is: reads first, the suite green for both, writes with the same bytes, and only then a format change with a recovery test.

## Known gaps

Today's behaviour, pinned by the suite as it is. Fixing any of these is a protocol change and needs every writer to agree.

1. Steal race. A waiter reads the metadata, judges the lock stale, and later removes the file. If another waiter removes the stale lock and creates a new one in between, the first waiter removes the new, live lock and creates its own. Two holders run at once. Pinned by "stale-lock steal race" in the crash suite.
2. Silent reset on corrupt JSON. `readJsonFile` returns the fallback for any read or parse error. `updateJsonFile` then writes the updater's result over the broken file, and the old content is lost. Pinned by "silently resets" in the infra suite.
3. Temp file leak. A writer killed before the rename leaves its temp file. Nothing removes it. Pinned in the crash suite.
4. Pid reuse and Windows. A reused pid keeps a dead holder's lock alive until 30 s. `process.kill(pid, 0)` on Windows does not test liveness the same way, and renaming over an open file fails there with `EPERM` or `EBUSY` where POSIX succeeds. Neither is tested.
5. Clock jumps. `acquiredAt` is wall-clock time. A forward jump makes live locks look stale. A backward jump makes dead locks last longer. Mtime has the same problem.
6. No fsync (see [What a crash does](#what-a-crash-does)).
7. Release is read-then-remove, not atomic. The owner check keeps the harm small.
8. No lock refresh. See the 30 s limit above.

## Running the suite

```
npx vitest run tests/fs-protocol-infra.test.ts tests/fs-protocol-crash-infra.test.ts
```

Both files are in the default `npm test`. Together they take about 5 s.

Each implementation is a driver: a program started as `<driver> <command>`, with the JSON arguments on stdin, that prints one JSON line, `{"ok":true,"result":...}` or `{"ok":false,"error":"...","code":"..."}`. Commands:

| Command | Arguments | Does |
| --- | --- | --- |
| `withLock` | `root, file, holdMs?, readyFile?, gateFile?, logFile?, lockOptions?` | Take the lock, log `enter <pid>`, create `readyFile`, wait for `gateFile` or `holdMs`, log `exit <pid>`, release. |
| `writeJson` | `root, file, data, repeat?` | Atomic write. With `repeat` n, write n times with an `i` field. |
| `update` | `root, file, key, fallback?, repeat?, holdMs?, readyFile?, afterCommitLog?, failUpdater?, failHook?, lockOptions?` | Locked update that adds 1 to `key`. `failUpdater` throws inside the updater; `failHook` throws inside `afterCommit`. |
| `readLocked` | `root, file, fallback?, holdMs?, gateFile?, readyFile?` | `readJsonFileLocked`: take the lock, read, create `readyFile`, wait for `gateFile` or `holdMs`, release. Returns the record. |
| `nestedLock` | `root, file, lockOptions?` | Take the lock, then ask for the same lock again. Must fail with `LOCK_TIMEOUT`. |

To add an implementation, append an entry to `IMPLEMENTATIONS` in `tests/helpers/fs-protocol.ts` with its command and which optional features it has (`afterCommit`, `faultInjection`). The TypeScript driver is `tests/helpers/fs-protocol-driver.mjs`. Its fault hooks use two environment variables: `FS_PROTOCOL_HANG_RENAME=<file>` stops the writer at the rename, and `FS_PROTOCOL_GATE_RM=<file>` stops a waiter before it removes a stale lock. An implementation without them sets `faultInjection: false`, and those two cases are skipped.

Tests use `mkdtemp` and `ensureHarnessRepository`, never the ambient `HARNESS_ROOT`.

### Error codes

The suite matches errors by `code`, not by message text. The driver maps its own errors to these codes. Messages are free text.

| Code | When | TypeScript message, for reference |
| --- | --- | --- |
| `LOCK_TIMEOUT` | Acquire used all its attempts. | `Timed out acquiring lock for <lock path>` |
| `PATH_OUTSIDE_ROOT` | A record path escapes the root. | `Path must stay inside <root>: <path>` |
| `INJECTED_FAILURE` | `failUpdater` or `failHook` fired. Test-only. | `injected failure` |
| `IO_ERROR` | Any other failure, for example a disk error. | the system error |

`lockOptions` takes `maxAttempts`, `retryDelayMs` and `staleMs` (milliseconds; defaults 100, 25, 30000). No production caller sets them; they exist so tests can wait less. A driver that cannot take them MUST still honour the defaults, and the cases that need short waits then run slower.
