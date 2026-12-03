# Native run events read, in-process, off by default

- Date: 2026-12-03
- Status: accepted. Part of #36, round 3. Stacks on #53 (ADR 0006).

## Decision

- `crates/mc-runevents` reads `data/runs/<runId>/events.ndjson` and returns the accepted lines as one compact JSON array. `mc-native` exports it as `run_events`. `API_VERSION` goes from 1 to 2, so a glue that expects `runEvents` refuses an older binary.
- Off by default. `MC_NATIVE_RUN_EVENTS=1` turns it on. It shares `MC_NATIVE_HISTORY_PATH` and the loader in `src/core/tasks/history-native.ts` with the history scan. Writes (`appendRunEvent`, the sequence counter) stay in TypeScript.
- Two callers, one native call per read: `readRunEvents` (SSE replay, `since`) and `streamRunEvents` (task usage report). The usage route now asks for `types: ["usage"]`, so only usage lines cross the boundary. TypeScript still folds the totals (`usage-aggregate.ts`); porting the fold would copy `sanitizeUsage` for no read-side gain.
- Lines are passed through as written. They are validated by a Rust parse but never re-serialised. This closes the number finding of the #53 review: `1e19`, `1.0`, `-0` and `18446744073709551616` reach `JSON.parse` with the writer's own text, so the parsed values are identical, including `-0`.

## Parity rules

| Input | TypeScript | Native |
|---|---|---|
| `readRunEvents` split and trim | split `\n`, `String.trim` (includes U+00A0, U+FEFF, U+2028; not U+0085) | same set, written out in `is_js_space` |
| `streamRunEvents` split | `readline`: `\r\n`, `\n`, lone `\r`; no trim, so a BOM line is skipped | same |
| Keep rule | object with a numeric `seq` (`> since` in `read`) | same; last duplicate key wins; escaped keys (`"se\u0071"`) decode |
| Torn last line, blank lines, bad JSON, arrays, scalars, `seq` as string | skipped | skipped |
| Invalid UTF-8 | replaced with U+FFFD | same (`from_utf8_lossy`) |
| Missing file or runs directory | `[]` | `[]` |
| Lone surrogate escape in `type`/`seq`, number beyond f64 (`1e999`), nesting beyond 128 | accepted by `JSON.parse` | whole call returns an error, TypeScript answers |
| Directory, fifo, file over 128 MiB, symlink leaving `data/runs` | `[]`, hang, read in full, followed | error, TypeScript answers (unchanged behaviour) |
| Run id with `/`, `\`, `..`, `:`, empty | TypeScript path check | error, TypeScript answers |

Lone surrogates inside fields the reader does not inspect (`text`) are accepted by both sides and pass through.

## Safety rules

Same as ADR 0006: read-only, no environment reads, no global state, root must be absolute, panics are caught and come back as an error. Added here: the file must be a regular file of at most 128 MiB (this bounds memory), checked before it is opened so a fifo cannot block the thread, and the real path must stay under the real `<root>/data/runs`. A swap between the check and the read is not guarded; only a local writer of the runs directory could cause it. A call error logs one line each time, as for history.

## Measurements

Apple M1 Pro (not the CI runner), Node 26.13.1, release build, 5 warm-ups and 100 timed runs, `npm run bench:runevents`. Milliseconds for one call, including the file read and `JSON.parse` of the result.

```text
| lines | bytes | query | TS median | TS p95 | native median | native p95 | native/TS (median) |
|---:|---:|---|---:|---:|---:|---:|---:|
| 1000 | 119610 | read all (since 0) |     0.72 |     0.79 |     0.87 |     1.04 | 1.2x |
| 1000 | 119610 | read tail (since count-50) |     0.68 |     0.77 |     0.40 |     0.42 | 0.6x |
| 1000 | 119610 | usage totals (stream) |     1.01 |     1.36 |     0.64 |     0.68 | 0.6x |
| 20000 | 2504012 | read all (since 0) |    12.58 |    13.96 |    15.10 |    17.35 | 1.2x |
| 20000 | 2504012 | read tail (since count-50) |    13.02 |    13.78 |     5.56 |     5.70 | 0.4x |
| 20000 | 2504012 | usage totals (stream) |    16.05 |    16.24 |    10.28 |    10.60 | 0.6x |
| 100000 | 12680014 | read all (since 0) |    72.69 |    75.99 |    84.32 |    98.54 | 1.2x |
| 100000 | 12680014 | read tail (since count-50) |    67.50 |    69.96 |    27.46 |    28.03 | 0.4x |
| 100000 | 12680014 | usage totals (stream) |    79.28 |    80.43 |    51.47 |    52.11 | 0.6x |
```

Native wins when it returns fewer lines (a tail read, usage lines only): 0.4x to 0.6x of the TypeScript time. It loses by 1.2x when every line comes back, because the cost is then the copy to a JS string and `JSON.parse`, which both paths pay. The causes were not profiled. One machine, one run set; rerun on the CI runner before quoting.

## Not done here

Nothing in the SSE route changed: it still replays with `since` and then streams live events from TypeScript. `nextSeq` in the writer reads the whole file once per run per process and now benefits from the same call; a "last seq only" export would remove that copy but was not asked for.
