# Native binding: napi-rs, in-process, off by default

- Date: 2026-12-03
- Status: accepted (base only). Part of #36, round 2, F1.

## Decision

- Rust runs inside the Node process as a native addon built with napi-rs, feature `napi8`. N-API is ABI-stable, so one binary per OS, CPU and libc serves every Node version from 20 up (`engines.node >=20`).
- The first export is the operational history page scan (`history_page`). It is read-only, one call per page, and confined to the harness root.
- It is off by default. `MC_NATIVE_HISTORY=1` turns it on and `MC_NATIVE_HISTORY_PATH` names the built `.node` file. Nothing else changes for users.
- This PR builds locally only (`npm run native:build`, output `target/native/mc-native.node`). There are no per-platform npm packages and no `release.yml` change. `target/` is git-ignored and outside `package.json` `files`, and a test asserts that `files` lists no Rust path.
- CI is one new workflow, Linux x64 only: `fmt --check`, `clippy -D warnings`, `test --locked`, and the parity tests with `MC_REQUIRE_NATIVE=1`.

## Why napi-rs

| Option | Verdict |
|---|---|
| Subprocess per call (PR #49, ADR 0005) | Lost on spawn cost: 3 to 4 ms per call, more than a whole TypeScript page. |
| napi-rs | Chosen. Stable ABI, no per-Node-version builds, the same tool class the repo already ships (`node-pty` ships prebuilds). |
| neon, node-bindgen | Less used, no advantage here. |
| Persistent service | A second process the owner does not want. |
| Wasm, Web Worker | Skipped on purpose: the data is files on disk, so there is nothing to move off the main thread. |

Taken from the owner guideline: Rust 2024, release profile `opt-level = 3`, `lto`, `codegen-units = 1`, `strip`, one call per page, compact JSON payloads.

## Safety rules for every export

- Read-only. No writes, no environment reads, no global state. The root arrives in the request and must be absolute.
- Paths must start with `data/state/history-index/`, hold no `..`, `.`, empty part, `\`, NUL or `:`, and must resolve under the canonical root (a symlink that leaves the root is refused).
- A panic must not reach Node. `panic = "abort"` is not used, so unwinding works: `page_json_caught` catches it and returns an error. A segfault or an abort in Rust still kills the server. Two more failures sit outside `catch_unwind`: out-of-memory on a huge segment aborts the process, and a blocking read on a named pipe would stop the event loop while the index lock is held. Only TypeScript writes segments, so both need a hand-made file. The scan rejects any segment that is not a regular file before it reads (tested with a directory and a named pipe); memory is not bounded. That is the new risk compared with a subprocess, and it is why the module is read-only, small and off by default.
- TypeScript keeps the history-index lock, the stat fingerprint and every write. It holds the lock while the native scan reads the segment files.

## Loader and fallback

`src/core/tasks/history-native.ts` returns `null` after one log line, and `listOperationalHistory` then runs the TypeScript scan. One test covers each case:

- module missing (path unset or file absent)
- wrong platform (the binary reports `<os>-<arch>`, compared with the process)
- load error (`require` throws)
- glue and binary version mismatch (`api_version` against `NATIVE_API_VERSION`, or exports missing)
- call error (the call throws, or returns text that is not a page)

A load failure is final for the process and logs once. A call error logs each time and the next call tries again. After 3 call errors in a row the process stops calling native and logs that once; a success resets the count.

## Parity rules

Same as ADR 0005, with these additions.

- JSON output: `serde_json` with `preserve_order`, so event keys keep the written order. Strings, non-BMP text and key order match byte for byte. Numbers match as parsed values, not as text: the native text can differ (`1.0` against `1`, `-0.0` against `0`, `1.2345678901234567e+20` against `123456789012345680000`). The loader runs `JSON.parse` on the native text, so callers see equal values. A test covers 1e19 to 1e21, `1.0` and `-0`. That test found a real difference: serde_json's default float parser read `123456789012345680000` one step off, so the `float_roundtrip` feature is on.
- Cursor order: the read path compares code units, the index writer uses `localeCompare` (issue #51). This PR does not fix it. The test "pins today's cursor order" asserts that a page-size-1 walk of tied ids that differ in case loses events, as TypeScript does today. When #51 is fixed, change that expectation and the native scan together.
- Case folding: Rust lower-cases with Unicode default rules. It matches `toLocaleLowerCase()` except in the Turkish, Azeri and Lithuanian locales. No test sets a locale.

## Measurements

Numbers only. Apple M1 Pro (not the CI runner), Node 26.13.1, release build, 200 timed runs after 5 warm-ups, `npm run bench:native`. Milliseconds for one `listOperationalHistory` call, which includes the stat fingerprint and the file lock on both paths, so it is end-to-end latency.

Call overhead: one raw binding call, empty page, no file reads, no loader: the `napi call` line below, in microseconds.

```text
> node --experimental-strip-types --disable-warning=ExperimentalWarning crates/mc-native/bench/latency.ts

runs=200 node=v26.13.1 darwin/arm64 cpus=Apple M1 Pro
napi call, empty page: median 12.3 us  p95 12.5 us

| events | segments | query | TS median | TS p95 | native median | native p95 | native/TS (median) |
|---:|---:|---|---:|---:|---:|---:|---:|
| 1000 | 4 | first page (50) |     1.03 |     1.70 |     1.37 |     1.97 | 1.3x |
| 1000 | 4 | worst case: no match, 16 segments |     1.99 |     2.72 |     3.08 |     3.61 | 1.5x |
| 1000 | 4 | filtered: actor+q |     1.52 |     2.19 |     2.41 |     3.22 | 1.6x |
| 10000 | 40 | first page (50) |     1.14 |     1.79 |     1.56 |     2.24 | 1.4x |
| 10000 | 40 | worst case: no match, 16 segments |     5.32 |     6.24 |     9.64 |    10.19 | 1.8x |
| 10000 | 40 | filtered: actor+q |     1.56 |     2.26 |     2.39 |     2.89 | 1.5x |
| 100000 | 391 | first page (50) |     1.59 |     2.15 |     2.17 |     2.59 | 1.4x |
| 100000 | 391 | worst case: no match, 16 segments |     5.90 |     6.53 |    10.31 |    10.85 | 1.7x |
| 100000 | 391 | filtered: actor+q |     2.14 |     2.64 |     3.19 |     3.62 | 1.5x |
```

The native scan is slower than TypeScript at every row. The spawn cost is gone (12 us per call against 3 to 4 ms), but native is still 1.2x to 1.8x slower. The cause was not profiled. A likely one: the scan parses every event into `serde_json::Value` and lower-cases each searched field. This ADR does not decide whether that matters; the owner chose to migrate regardless. Rows are one machine and one run set; rerun on the CI runner before quoting them.

## Not done here

Per-platform packages and `optionalDependencies` (F3), the OS matrix (F2), `release.yml`, Node 20 smoke on CI, musl, Windows, Bun and Deno.
