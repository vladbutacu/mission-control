import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import { listOperationalHistory, recordOperationalEvent } from "../src/core/tasks/history.ts";
import { queryHistoryNative, type NativeHistoryRequest } from "../src/core/tasks/history-native.ts";

// Wrap the adapter so a test can tell "the executable answered" from "TypeScript answered".
vi.mock("../src/core/tasks/history-native.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/tasks/history-native.ts")>();
  return { ...original, queryHistoryNative: vi.fn(original.queryHistoryNative) };
});

const native = vi.mocked(queryHistoryNative);
const REPO = path.resolve(import.meta.dirname, "..");
const binaryName = process.platform === "win32" ? "mc-history.exe" : "mc-history";
const binary = [process.env["MC_NATIVE_HISTORY_BIN"], ...["release", "debug"].map((p) => path.join(REPO, "target", p, binaryName))]
  .find((candidate) => candidate && existsSync(candidate));
// The CI rust job sets MC_REQUIRE_NATIVE=1 so a missing binary fails there instead of skipping.
const requireNative = process.env["MC_REQUIRE_NATIVE"] === "1";
const posix = process.platform !== "win32";

const emptyRequest = (root: string): NativeHistoryRequest => ({
  root, segments: [], pageSize: 5, maxSegments: 16, filters: { terms: [] }
});

describe("history native adapter", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "mc-native-adapter-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  async function script(name: string, body: string): Promise<string> {
    const file = path.join(dir, name);
    await writeFile(file, `#!/usr/bin/env node\n${body}\n`);
    await chmod(file, 0o755);
    return file;
  }
  const run = (binaryPath: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    queryHistoryNative(emptyRequest(dir), { binary: binaryPath, ...options });

  it("reports a missing binary and a binary that cannot start", async () => {
    expect(await run(path.join(dir, "absent"))).toEqual({ ok: false, reason: "missing-binary" });
    if (!posix) return;
    const plain = path.join(dir, "not-executable");
    await writeFile(plain, "x", { mode: 0o644 });
    expect(await run(plain)).toEqual({ ok: false, reason: "spawn-failed" });
  });

  it.skipIf(!posix)("reports a non-zero exit with bounded stderr", async () => {
    const bin = await script("exit3.cjs", `process.stderr.write("x".repeat(1_000_000)); process.exit(3);`);
    const outcome = await run(bin);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason.startsWith("exit-3")).toBe(true);
      expect(outcome.reason.length).toBeLessThan(260);
    }
  });

  it.skipIf(!posix)("stops a child that writes too much to stdout", async () => {
    const bin = await script("flood.cjs", `process.stdout.write("x".repeat(9 * 1024 * 1024)); setInterval(() => {}, 1000);`);
    expect(await run(bin)).toEqual({ ok: false, reason: "stdout-too-large" });
  });

  it.skipIf(!posix)("rejects invalid UTF-8 and invalid JSON", async () => {
    const bad = await script("badutf.cjs", `process.stdout.write(Buffer.from([0xff, 0xfe]));`);
    expect(await run(bad)).toEqual({ ok: false, reason: "invalid-utf8" });
    const junk = await script("junk.cjs", `process.stdout.write("not json");`);
    expect(await run(junk)).toEqual({ ok: false, reason: "invalid-json" });
    const shape = await script("shape.cjs", `process.stdout.write('{"entries":1,"next":null}');`);
    expect(await run(shape)).toEqual({ ok: false, reason: "invalid-shape" });
  });

  it.skipIf(!posix)("kills a child that outlives the timeout", async () => {
    const pidFile = path.join(dir, "timeout.pid");
    const bin = await script("hang.cjs", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    expect(await run(bin, { timeoutMs: 300 })).toEqual({ ok: false, reason: "timeout" });
    const pid = Number(await readFile(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  });

  it.skipIf(!posix)("rejects on abort and kills the child", async () => {
    const pidFile = path.join(dir, "abort.pid");
    const bin = await script("hang2.cjs", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    const pending = run(bin, { signal: controller.signal });
    await vi.waitFor(async () => expect(Number(await readFile(pidFile, "utf8"))).toBeGreaterThan(0));
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    const pid = Number(await readFile(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    await expect(run(bin, { signal: controller.signal })).rejects.toBeDefined();
  });
});

describe.skipIf(!binary && !requireNative)("history native parity", () => {
  let root: string;
  const roots: string[] = [];
  const saved = { flag: process.env["MC_NATIVE_HISTORY"], bin: process.env["MC_NATIVE_HISTORY_BIN"] };

  beforeAll(() => {
    if (!binary) throw new Error("MC_REQUIRE_NATIVE=1 but no mc-history binary was found. Run cargo build first.");
    process.env["MC_NATIVE_HISTORY_BIN"] = binary;
  });
  afterEach(() => { native.mockClear(); });
  afterAll(async () => {
    if (saved.flag === undefined) delete process.env["MC_NATIVE_HISTORY"]; else process.env["MC_NATIVE_HISTORY"] = saved.flag;
    if (saved.bin === undefined) delete process.env["MC_NATIVE_HISTORY_BIN"]; else process.env["MC_NATIVE_HISTORY_BIN"] = saved.bin;
    await Promise.all(roots.map((dirPath) => rm(dirPath, { recursive: true, force: true })));
  });

  async function newRoot(events?: unknown[]): Promise<string> {
    const dirPath = await mkdtemp(path.join(os.tmpdir(), "mc-history-rust-"));
    roots.push(dirPath);
    await ensureHarnessRepository(dirPath);
    // The real index writer builds the segments the first time a page is listed.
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
  /** Same query on both paths; asserts equal results and that the executable did the native one. */
  async function same(rootDir: string, query: Query, expectNative = true) {
    const expected = await page(rootDir, query, false);
    native.mockClear();
    const actual = await page(rootDir, query, true);
    expect(actual).toEqual(expected);
    if (expectNative && "page" in expected) {
      expect(native).toHaveBeenCalled();
      const outcome = await native.mock.results.at(-1)!.value;
      expect(outcome).toMatchObject({ ok: true });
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
    root = await newRoot();
    expect((await same(root, {})).page).toEqual({ entries: [], pageSize: 50, nextCursor: null });
  });

  it("matches on a few events recorded through the normal writer", async () => {
    root = await newRoot();
    for (let i = 0; i < 4; i++) {
      await recordOperationalEvent(root, { id: `r-${i}`, eventTime: "2026-02-01T00:00:00.000Z", action: "x", outcome: "ok", summary: `S ${i}` });
    }
    const result = await same(root, {});
    expect(result.page?.entries.map((entry) => entry.id)).toEqual(["r-3", "r-2", "r-1", "r-0"]);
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
      // Not 700: the index orders mixed-case ids with localeCompare but the cursor compares code
      // units, so a walk can skip tied events that differ in case. Both paths do the same; see
      // docs/decisions/0005-rust-history-subprocess.md.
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

    it("answers from TypeScript, with the same result, when a segment file is gone", async () => {
      const copy = await newRoot(makeEvents(520));
      await listOperationalHistory(copy, {}); // builds the index with the real writer
      const files = await readdir(path.join(copy, "data/state/history-index"));
      await rm(path.join(copy, "data/state/history-index", files[0]!));
      const expected = await page(copy, { pageSize: 20 }, false);
      native.mockClear();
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
      const actual = await page(copy, {}, true);
      expect(expected.error).toBe("Invalid operational history segment path.");
      expect(actual).toEqual(expected);
    });
  });

  it("matches on tied times with ids that differ only in case and in UTF-16 versus byte order", async () => {
    const time = "2026-05-05T05:05:05.000Z";
    const ids = ["a", "B", "b", "A", "\uFF5E", "\u{1F600}", "é", "z"];
    // Stored order comes from the real index writer; the scan only compares, so both paths must agree.
    root = await newRoot(ids.map((id) => ({ id, eventTime: time, actor: "Ada", action: "x", outcome: "ok", summary: `S ${id}`, taskId: "t", taskTitle: "T" })));
    await same(root, {});
    for (const pageSize of [1, 2, 3]) await walk(root, { pageSize });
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

  it("refuses a root that is not absolute and a path outside the root", () => {
    for (const request of [
      { root: "relative/root", segments: [], pageSize: 5, maxSegments: 16 },
      { root: os.tmpdir(), segments: [{ file: "data/state/history-index/../../../x.json", first: { eventTime: "t", id: "a" }, last: { eventTime: "t", id: "a" } }], pageSize: 5, maxSegments: 16 }
    ]) {
      const result = spawnSync(binary!, [], { input: JSON.stringify(request), encoding: "utf8" });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
    }
  });

  it("exits by its own deadline when stdin never closes", async () => {
    const child = spawn(binary!, ["--deadline-ms", "300"], { stdio: ["pipe", "ignore", "ignore"] });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(5);
  });

  it.skipIf(!posix)("does not outlive a parent that is killed", async () => {
    const parent = spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const child = spawn(process.argv[1], ["--deadline-ms", "1500"], { stdio: ["pipe", "ignore", "ignore"] });
      console.log(child.pid);
      setInterval(() => {}, 1000);
    `, binary!], { stdio: ["ignore", "pipe", "ignore"] });
    const pid = await new Promise<number>((resolve) => parent.stdout.once("data", (chunk: Buffer) => resolve(Number(chunk.toString()))));
    parent.kill("SIGKILL");
    // stdin closes with the parent, so the child ends well before its deadline.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
  });
});
