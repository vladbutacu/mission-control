# Operational history page query in a Rust subprocess: no-go, keep TypeScript

- Date: 2026-12-03
- Status: accepted. This record is all that lands on main. The code stays on the branch `spike/rust-history-subprocess` (head fd11243).

## Decision

- `listOperationalHistory` keeps running in TypeScript. Do not turn the subprocess on.
- The spike is not merged. It lives on [`spike/rust-history-subprocess`](https://github.com/vladbutacu/mission-control/tree/spike/rust-history-subprocess), so a later round can reuse the scan port (`crates/mc-history/src/lib.rs`) and the parity tests.
- Do not move the next domain on the strength of this spike. A subprocess per call is 2 to 4 times slower than the current scan at every size measured.

## What was built (on the spike branch)

- `crates/mc-history`: a read-only executable. It reads one JSON request on stdin and writes one JSON page on stdout.
- `src/core/tasks/history-native.ts`: the Node adapter. One spawn per page, never per event.
- TypeScript still owns the index sync, the stat fingerprint, the file lock and every write. It holds the lock and passes the root and segment paths. Rust never reads `HARNESS_ROOT`, never writes, and refuses a segment path outside `data/state/history-index/` or a symlink that leaves the root.
- No durable format changed.
- Release profile: `opt-level = 3`, `lto`, `codegen-units = 1`, `panic = "abort"`, `strip`. With `panic = "abort"` every failure is a `Result` mapped to an exit code in `main`.

## Parity rules

- Scope: everything `listOperationalHistory` does after the index is current: filters, `q` search, cursor, page size, the 16-segment cap and its continuation cursor.
- Ordering: the read path never sorts. It compares event times and ids with `<` and `>`, which order UTF-16 code units. Rust does the same (`encode_utf16`), not byte order. The two differ for characters above U+FFFF against U+E000 to U+FFFF. `localeCompare` runs only when events are written, so it is not ported.
- Case folding: TypeScript trims and lower-cases the filters. Rust lower-cases each event field with Unicode default rules. This matches `toLocaleLowerCase()` in any locale except Turkish, Azeri and Lithuanian.
- A missing `summary` reads as `undefined` in search, as the template string does.
- Anything Rust cannot answer exactly returns a fallback: a field of the wrong type, a missing or malformed segment, an unknown path. TypeScript then answers and raises its own error, so error behaviour is the TypeScript behaviour.

## Failure handling in the adapter

Timeout, abort (`AbortSignal`), failed start, non-zero exit, stdout over 8 MiB, stderr over 16 KiB, invalid UTF-8, invalid JSON and a missing binary each have a test. All except an abort fall back to TypeScript. The child ends at its own deadline, at stdin EOF, or on a broken pipe, so a killed parent leaves no orphan.

## Measurements

Apple M1 Pro, Node 26.13.1, 40 timed runs after 5 warm-ups, release build, `crates/mc-history/bench/latency.ts`. Times are milliseconds for one `listOperationalHistory` call, which includes the stat fingerprint and the file lock on both paths.

| events | segments | query | TS median | TS p95 | native median | native p95 |
|---:|---:|---|---:|---:|---:|---:|
| 1000 | 4 | first page (50) | 1.11 | 1.60 | 4.33 | 5.24 |
| 1000 | 4 | no match, all segments | 1.97 | 2.60 | 6.36 | 38.16 |
| 1000 | 4 | actor and q | 1.84 | 2.43 | 5.76 | 7.35 |
| 10000 | 40 | first page (50) | 1.61 | 2.40 | 4.63 | 5.40 |
| 10000 | 40 | no match, 16 segments | 5.49 | 7.29 | 11.07 | 12.46 |
| 10000 | 40 | actor and q | 1.57 | 2.00 | 5.33 | 5.67 |
| 100000 | 391 | first page (50) | 1.71 | 3.25 | 5.39 | 6.27 |
| 100000 | 391 | no match, 16 segments | 6.17 | 7.44 | 12.54 | 15.00 |
| 100000 | 391 | actor and q | 2.56 | 3.14 | 6.84 | 9.11 |

- Process floor: `spawnSync` of the binary with an empty request takes 2.57 ms median, 3.97 ms p95. An empty Node process takes 112.78 ms for scale.
- Serialization: the whole segment list goes in the request (about 100 bytes per segment) and the page comes back as JSON. Each adds a parse and a stringify, and the worst case parses 16 segment files in Rust and again in Node.
- The worst page reads about 4,000 events. Node does that in about 6 ms. A 50 ms to 100 ms bar for porting (the owner guideline) is never reached.
- An independent rerun (40 runs, quiet machine, same host) gave TS medians of 1.29 to 6.26 ms and native medians of 5.13 to 13.06 ms. Native was slower in all nine rows, by 1.9x to 4.1x.
- Load matters: a 20-run pass right after the full test suite was noisy (1.1x to 2.7x). Trust quiet 40-run passes.
- Not measured: peak memory under load, Windows, a cold disk cache.

## Why

The scan is small and already fast. Spawn and two JSON hops cost more than the Rust scan saves.

## Finding outside this issue

The index sorts events with `localeCompare`, and the cursor compares code units. When tied events have ids that differ only in case, a cursor walk can skip events. Four events with ids `a`, `B`, `b`, `A` at one time and a page size of 1 return only `B`. It reproduces on main with no Rust involved. Tracked in #51. Not fixed here.

## Notes for any future rollout

- Key order: Rust re-serializes each event and sorts keys alphabetically. TypeScript keeps the written order. JSON readers see the same object, but anything that compares text would not. Turn on serde_json `preserve_order` if that matters. The parity tests use `toEqual`, which ignores key order.
- Locale: Rust lower-cases with Unicode default rules. TypeScript `toLocaleLowerCase()` follows the process locale. They differ for Turkish, Azeri and Lithuanian. No test sets a locale.
- Hung binary: a stuck child costs the full timeout (10 s) on every call, with the index lock held, and the TypeScript scan then runs inside the same lock. The lock goes stale at 30 s. A rollout needs a failure counter that stops trying after a few failures, and a timeout well under the lock's stale time.
- The `signal` option added to `listOperationalHistory` had no caller. Wire a request abort in, or leave it out.
- CI lane: give a Rust workflow a path filter so it does not run on every PR.
- The walk test could only assert "more than 600 of 700 events" because of #51. Once #51 is fixed, assert every event exactly once.

## Consequences

- Revisit only with a persistent process or a native binding, and only if a profile shows a page above 50 ms.
- Packaging a per-OS binary, release provenance and a platform matrix are not solved here. `MC_NATIVE_HISTORY_BIN` points at a binary; the default path works from a source checkout only.
- On the spike branch the CI `rust` job runs `cargo fmt --check`, `clippy -D warnings`, build and test with `--locked`, then the parity tests against the built binary.

## Links

- Issue #36 (bullets 2 and 3)
- Issue #51 (cursor skip bug, found during #36)
- Branch `spike/rust-history-subprocess`
