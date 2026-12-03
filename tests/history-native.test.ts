import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import { listOperationalHistory, recordOperationalEvent } from "../src/core/tasks/history.ts";
import {
  NATIVE_API_VERSION,
  createNativeHistory,
  queryHistoryNative,
  type NativeHistoryRequest,
  type NativeLoaderDeps
} from "../src/core/tasks/history-native.ts";

// Wrap the loader so a test can tell "the native module answered" from "TypeScript answered".
vi.mock("../src/core/tasks/history-native.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/tasks/history-native.ts")>();
  return { ...original, queryHistoryNative: vi.fn(original.queryHistoryNative) };
});

const native = vi.mocked(queryHistoryNative);
const REPO = path.resolve(import.meta.dirname, "..");
const built = process.env["MC_NATIVE_HISTORY_PATH"] ?? path.join(REPO, "target/native/mc-native.node");
// The CI rust job sets MC_REQUIRE_NATIVE=1 so a missing build fails there instead of skipping.
const requireNative = process.env["MC_REQUIRE_NATIVE"] === "1";

const request = (root: string): NativeHistoryRequest => ({ root, segments: [], pageSize: 5, maxSegments: 16, filters: {} });

describe("native history loader falls back with one log line", () => {
  const goodBinding = {
    apiVersion: () => NATIVE_API_VERSION,
    target: () => "linux-x86_64",
    historyPage: () => JSON.stringify({ entries: [], next: null })
  };
  function setup(overrides: Partial<NativeLoaderDeps> = {}, binding: unknown = goodBinding) {
    const log = vi.fn();
    const load = vi.fn(() => binding);
    const loader = createNativeHistory({
      env: { MC_NATIVE_HISTORY: "1", MC_NATIVE_HISTORY_PATH: "/x/mc-native.node" },
      platform: "linux", arch: "x64", exists: () => true, load, log, ...overrides
    });
    return { loader, log, load };
  }

  it("is off by default: no load, no log", () => {
    const { loader, log, load } = setup({ env: { MC_NATIVE_HISTORY_PATH: "/x/mc-native.node" } });
    expect(loader.page(request("/r"))).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("answers when everything matches", () => {
    const { loader, log } = setup();
    expect(loader.page(request("/r"))).toEqual({ entries: [], next: null });
    expect(log).not.toHaveBeenCalled();
  });

  it("module missing: path unset", () => {
    const { loader, log } = setup({ env: { MC_NATIVE_HISTORY: "1" } });
    expect(loader.page(request("/r"))).toBeNull();
    expect(loader.page(request("/r"))).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("module missing");
  });

  it("module missing: file absent", () => {
    const { loader, log, load } = setup({ exists: () => false });
    expect(loader.page(request("/r"))).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("module missing");
  });

  it("wrong platform", () => {
    const { loader, log } = setup({ platform: "darwin", arch: "arm64" });
    expect(loader.page(request("/r"))).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("wrong platform: binary linux-x86_64, process macos-aarch64");
  });

  it("load error", () => {
    const { loader, log } = setup({ load: () => { throw new Error("dlopen failed"); } });
    expect(loader.page(request("/r"))).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("load error: dlopen failed");
  });

  it("glue and binary version mismatch", () => {
    const { loader, log } = setup({}, { ...goodBinding, apiVersion: () => NATIVE_API_VERSION + 1 });
    expect(loader.page(request("/r"))).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("version mismatch");
  });

  it("glue and binary mismatch: exports missing", () => {
    const { loader, log } = setup({}, { apiVersion: () => NATIVE_API_VERSION });
    expect(loader.page(request("/r"))).toBeNull();
    expect(log.mock.calls[0]![0]).toContain("exports are missing");
  });

  it("call error: the binding throws", () => {
    const { loader, log } = setup({}, { ...goodBinding, historyPage: () => { throw new Error("panic: boom"); } });
    expect(loader.page(request("/r"))).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toContain("call error: panic: boom");
  });

  it("call error: the binding returns text that is not a page", () => {
    for (const text of ["not json", '{"entries":1,"next":null}', '{"entries":[],"next":{"id":1}}']) {
      const { loader, log } = setup({}, { ...goodBinding, historyPage: () => text });
      expect(loader.page(request("/r"))).toBeNull();
      expect(log).toHaveBeenCalledOnce();
    }
  });

  it("stops calling native after 3 call errors in a row and logs once", () => {
    const historyPage = vi.fn(() => { throw new Error("segment unreadable"); });
    const { loader, log } = setup({}, { ...goodBinding, historyPage });
    for (let i = 0; i < 6; i++) expect(loader.page(request("/r"))).toBeNull();
    expect(historyPage).toHaveBeenCalledTimes(3);
    expect(log.mock.calls.filter(([line]) => String(line).includes("disabled for this process"))).toHaveLength(1);
  });

  it("a success resets the error count", () => {
    let calls = 0;
    const historyPage = vi.fn(() => {
      if (++calls % 3 === 0) return JSON.stringify({ entries: [], next: null });
      throw new Error("x");
    });
    const { loader } = setup({}, { ...goodBinding, historyPage });
    for (let i = 0; i < 9; i++) loader.page(request("/r"));
    expect(historyPage).toHaveBeenCalledTimes(9);
  });

  it("keeps the build output out of the published package", async () => {
    const manifest = JSON.parse(await readFile(path.join(REPO, "package.json"), "utf8")) as { files: string[] };
    expect(manifest.files.filter((entry) => /^(target|crates|native|Cargo)/.test(entry))).toEqual([]);
  });
});

describe.skipIf(!existsSync(built) && !requireNative)("history native parity", () => {
  const roots: string[] = [];
  const saved = { flag: process.env["MC_NATIVE_HISTORY"], file: process.env["MC_NATIVE_HISTORY_PATH"] };

  beforeAll(() => {
    if (!existsSync(built)) throw new Error(`MC_REQUIRE_NATIVE=1 but ${built} is missing. Run npm run native:build.`);
    process.env["MC_NATIVE_HISTORY_PATH"] = built;
  });
  afterEach(() => { native.mockClear(); });
  afterAll(async () => {
    if (saved.flag === undefined) delete process.env["MC_NATIVE_HISTORY"]; else process.env["MC_NATIVE_HISTORY"] = saved.flag;
    if (saved.file === undefined) delete process.env["MC_NATIVE_HISTORY_PATH"]; else process.env["MC_NATIVE_HISTORY_PATH"] = saved.file;
    await Promise.all(roots.map((dirPath) => rm(dirPath, { recursive: true, force: true })));
  });

  async function newRoot(events?: unknown[]): Promise<string> {
    const dirPath = await mkdtemp(path.join(os.tmpdir(), "mc-history-native-"));
    roots.push(dirPath);
    await ensureHarnessRepository(dirPath);
    // The real TS writer stores the events; the real index writer builds the segments on first list.
    if (events) await writeJsonFile(dirPath, "data/state/history-events.json", { version: 1, events });
    return dirPath;
  }

  type Query = Parameters<typeof listOperationalHistory>[1];
  async function page(rootDir: string, query: Query, useNative: boolean) {
    if (useNative) process.env["MC_NATIVE_HISTORY"] = "1"; else delete process.env["MC_NATIVE_HISTORY"];
    try {
      return { page: await listOperationalHistory(rootDir, query) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }
  /** Same query on both paths. Equal parsed results (and equal re-serialized text), and the native module answered. */
  async function same(rootDir: string, query: Query, expectNative = true) {
    const expected = await page(rootDir, query, false);
    native.mockClear();
    const actual = await page(rootDir, query, true);
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    if (expectNative && "page" in expected) {
      expect(native).toHaveBeenCalled();
      expect(native.mock.results.at(-1)!.value).not.toBeNull();
    }
    return expected;
  }
  async function walk(rootDir: string, query: Query) {
    let cursor: string | undefined;
    const ids: string[] = [];
    for (let guard = 0; guard < 400; guard++) {
      const result = await same(rootDir, { ...query, ...(cursor ? { cursor } : {}) });
      if (!result.page) throw new Error(result.error);
      ids.push(...result.page.entries.map((entry) => entry.id));
      if (!result.page.nextCursor) return ids;
      cursor = result.page.nextCursor;
    }
    throw new Error("walk did not end");
  }

  const actors = ["Ada", "bob", "Ünal", "Zoë 😀"];
  const actions = ["run_started", "STEP_APPROVED", "merge"];
  const summaries = ["Straße gebaut", "ÄRGER im Build", "İstanbul deploy", "ΟΔΥΣΣΕΑΣ done", "plain text", "Deploy 😀 shipped"];
  function makeEvents(count: number): Array<Record<string, unknown>> {
    const base = Date.UTC(2026, 0, 1);
    return Array.from({ length: count }, (_, i) => ({
      id: `${i % 2 ? "E" : "e"}${String(i).padStart(5, "0")}`,
      eventTime: new Date(base + Math.floor(i / 3) * 60_000).toISOString(), // ties of three
      actor: actors[i % actors.length],
      action: actions[i % actions.length],
      outcome: "success",
      summary: summaries[i % summaries.length],
      taskId: `task-${i % 7}`,
      taskTitle: i % 4 ? `Task ${i % 7}` : "Größe prüfen",
      ...(i % 3 ? { projectId: `proj-${i % 3}` } : {}),
      ...(i % 5 === 0 ? { runId: `run-${i % 10}` } : {}),
      ...(i % 6 === 0 ? { targetTitle: "Zielgröße" } : {})
    }));
  }

  it("matches on an empty history", async () => {
    const root = await newRoot();
    expect((await same(root, {})).page).toEqual({ entries: [], pageSize: 50, nextCursor: null });
  });

  it("matches on a few events recorded through the normal writer", async () => {
    const root = await newRoot();
    for (let i = 0; i < 4; i++) {
      await recordOperationalEvent(root, { id: `r-${i}`, eventTime: "2026-02-01T00:00:00.000Z", action: "x", outcome: "ok", summary: `S ${i}` });
    }
    const result = await same(root, {});
    expect(result.page?.entries.map((entry) => entry.id)).toEqual(["r-3", "r-2", "r-1", "r-0"]);
  });

  it("returns the same parsed numbers for 1e19 to 1e21, 1.0 and -0", async () => {
    const root = await newRoot([{ id: "n", eventTime: "2026-04-04T00:00:00.000Z", actor: "Ada", action: "x", outcome: "ok", summary: "Numbers" }]);
    await listOperationalHistory(root, {}); // the real writer builds the index
    const dir = path.join(root, "data/state/history-index");
    const [file] = await readdir(dir);
    // Hand-written number text: the TS writer would normalize these, the native scan prints its own form.
    const numbers = '"a":123456789012345680000,"b":18446744073709551616,"c":1.0,"d":-0,"e":1e19,"f":1e21,"g":1E+20';
    await writeFile(path.join(dir, file!), `{"version":1,"events":[{"id":"n","eventTime":"2026-04-04T00:00:00.000Z","actor":"Ada","action":"x","outcome":"ok","summary":"Numbers",${numbers}}]}`);
    const expected = await page(root, {}, false);
    native.mockClear();
    const actual = await page(root, {}, true);
    expect(native.mock.results.at(-1)!.value).not.toBeNull();
    // Text can differ (1.0 against 1, -0.0 against 0); the parsed values may not.
    const entry = (actual.page!.entries[0] as unknown) as Record<string, number>;
    expect(actual).toEqual(expected);
    expect(entry["a"]).toBe(123456789012345680000);
    expect(entry["b"]).toBe(18446744073709552000);
    expect(entry["c"]).toBe(1);
    expect(Object.is(entry["d"], -0)).toBe(true);
    expect(entry["e"]).toBe(1e19);
    expect(entry["f"]).toBe(1e21);
    expect(entry["g"]).toBe(1e20);
  });

  it("returns the same bytes for key order, strings and non-BMP text", async () => {
    const odd = { zeta: 1, id: "a", eventTime: "2026-03-03T00:00:00.000Z", big: 1e21, small: 1e-7, neg: -0.5, emoji: "😀 \u{1F9D1}\u200D\u{1F4BB}", actor: "Ada", action: "x", outcome: "ok", summary: "Odd", alpha: 0 };
    const root = await newRoot([odd, { ...odd, id: "b", zeta: 2 }]);
    const result = await same(root, {});
    const text = JSON.stringify(result.page);
    expect(text).toContain('"zeta":1,"id":"a"'); // written order, not sorted
    expect(text).toContain('"big":1e+21'); // same text only because both print 1e+21
    expect(text).toContain("😀");
  });

  describe("multi-segment fixture", () => {
    let big: string;
    beforeAll(async () => { big = await newRoot(makeEvents(700)); }, 60_000);

    const queries: Array<[string, Query]> = [
      ["defaults", {}],
      ["page size 1", { pageSize: 1 }],
      ["page size 7", { pageSize: 7 }],
      ["page size clamped to 100", { pageSize: 5000 }],
      ["page size below 1", { pageSize: 0 }],
      ["page size NaN", { pageSize: Number.NaN }],
      ["fractional page size", { pageSize: 2.9 }],
      ["task filter", { taskId: "task-3" }],
      ["project filter", { projectId: "proj-2" }],
      ["run filter", { runId: "run-5" }],
      ["actor, mixed case", { actor: "  ADA " }],
      ["actor, non-ASCII", { actor: "ünal" }],
      ["action substring, mixed case", { action: "Step_" }],
      ["whitespace-only actor is ignored", { actor: "   " }],
      ["search, one term", { q: "plain" }],
      ["search, ß and umlaut", { q: "straße" }],
      ["search, upper-case umlaut", { q: "ÄRGER" }],
      ["search, final sigma", { q: "ΟΔΥΣΣΕΑΣ" }],
      ["search, dotted capital I", { q: "İstanbul" }],
      ["search, emoji", { q: "😀" }],
      ["search, two terms across fields", { q: "größe  bob" }],
      ["search, target title", { q: "zielgröße" }],
      ["search, blank", { q: "   " }],
      ["search, no match", { q: "nothing-matches-this" }],
      ["from", { from: "2026-01-01T02:00:00.000Z" }],
      ["to", { to: "2026-01-01T03:00:00.000Z" }],
      ["from and to", { from: "2026-01-01T02:00:00.000Z", to: "2026-01-01T05:00:00.000Z" }],
      ["from after everything", { from: "2030-01-01T00:00:00.000Z" }],
      ["combined filters", { taskId: "task-1", actor: "bob", q: "plain", pageSize: 3 }]
    ];
    it.each(queries)("%s", async (_name, query) => { await same(big, query); }, 30_000);

    it("walks every page with cursors and returns no event twice", async () => {
      const ids = await walk(big, { pageSize: 37 });
      // Fewer than 700 on purpose: issue #51 (the index orders with localeCompare, the cursor
      // compares code units). Today's TypeScript order is pinned here; both paths must agree.
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBeGreaterThan(600);
    }, 60_000);

    it("walks filtered pages", async () => {
      await walk(big, { pageSize: 11, q: "größe" });
      await walk(big, { pageSize: 13, from: "2026-01-01T01:00:00.000Z", to: "2026-01-01T06:00:00.000Z" });
    }, 60_000);

    it("starts from a cursor key at, before and after the stored range", async () => {
      const first = (await same(big, { pageSize: 1 })).page!.nextCursor!;
      await same(big, { cursor: first });
      for (const key of [{ eventTime: "2099-01-01T00:00:00.000Z", id: "a" }, { eventTime: "1999-01-01T00:00:00.000Z", id: "a" }]) {
        await same(big, { cursor: Buffer.from(JSON.stringify(key)).toString("base64url") });
      }
    });

    it("reports bad cursors the same way", async () => {
      for (const cursor of ["!!!", Buffer.from("{}").toString("base64url"), "x".repeat(2000)]) {
        const result = await same(big, { cursor }, false);
        expect(result.error).toBe("Invalid history cursor.");
      }
    });

    it("returns the same result when a segment file is gone", async () => {
      const copy = await newRoot(makeEvents(520));
      await listOperationalHistory(copy, {});
      const files = await readdir(path.join(copy, "data/state/history-index"));
      await rm(path.join(copy, "data/state/history-index", files[0]!));
      const expected = await page(copy, { pageSize: 20 }, false);
      const actual = await page(copy, { pageSize: 20 }, true);
      expect(actual).toEqual(expected);
      expect("page" in actual).toBe(true);
    });

    it("throws the same error for a segment path outside the history directory", async () => {
      const copy = await newRoot(makeEvents(300));
      await listOperationalHistory(copy, {});
      const indexFile = path.join(copy, "data/state/history-index.json");
      const index = JSON.parse(await readFile(indexFile, "utf8")) as { segments: Array<{ file: string }> };
      index.segments[0]!.file = "data/state/history-events.json";
      await writeFile(indexFile, JSON.stringify(index));
      const expected = await page(copy, {}, false);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const actual = await page(copy, {}, true);
      expect(expected.error).toBe("Invalid operational history segment path.");
      expect(actual).toEqual(expected);
    });
  });

  it("pins today's cursor order for tied ids that differ in case (issue #51)", async () => {
    const time = "2026-05-05T05:05:05.000Z";
    const ids = ["a", "B", "b", "A", "\uFF5E", "\u{1F600}", "é", "z"];
    // Stored order comes from the real index writer (localeCompare); the scan only compares code units.
    const root = await newRoot(ids.map((id) => ({ id, eventTime: time, actor: "Ada", action: "x", outcome: "ok", summary: `S ${id}`, taskId: "t", taskTitle: "T" })));
    const all = (await same(root, {})).page!.entries.map((entry) => entry.id);
    expect(all).toContain("B");
    // A page-size-1 walk loses events today. This asserts the current TypeScript result, which the
    // native path copies. When #51 is fixed, update this expectation, not the native scan alone.
    const walked = await walk(root, { pageSize: 1 });
    expect(walked.length).toBeLessThan(all.length);
    for (const pageSize of [2, 3]) await walk(root, { pageSize });
    for (const id of ids) await same(root, { cursor: Buffer.from(JSON.stringify({ eventTime: time, id })).toString("base64url") });
  });

  it("matches at the 16-segment cap and continues from its synthetic cursor", async () => {
    const capped = await newRoot(makeEvents(256 * 17 + 40));
    const first = await same(capped, { q: "nothing-matches-this" });
    expect(first.page!.entries).toEqual([]);
    expect(first.page!.nextCursor).not.toBeNull(); // 16 segments scanned, more remain
    const ids = await walk(capped, { q: "plain", pageSize: 100 });
    expect(ids.length).toBeGreaterThan(600);
  }, 120_000);

  it("refuses a relative root and a path outside the root, and the loader falls back", () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env["MC_NATIVE_HISTORY"] = "1";
    const key = { eventTime: "t", id: "a" };
    expect(queryHistoryNative({ ...request("relative/root") })).toBeNull();
    expect(queryHistoryNative({ ...request(os.tmpdir()), segments: [{ file: "data/state/history-index/../../../x.json", first: key, last: key }] })).toBeNull();
    expect(logged.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining("call error: request: root must be an absolute path"),
      expect.stringContaining("call error: request: Invalid operational history segment path.")
    ]);
  });
});
