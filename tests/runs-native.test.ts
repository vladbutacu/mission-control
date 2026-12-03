import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { appendRunEvent, readRunEvents, streamRunEvents, type RunEvent, type RunEventType } from "../src/core/runs/events.ts";
import { aggregateUsageEventStream } from "../src/core/runs/usage-aggregate.ts";
import { queryRunEventsNative } from "../src/core/tasks/history-native.ts";

// Wrap the loader so a test can tell "the native module answered" from "TypeScript answered".
vi.mock("../src/core/tasks/history-native.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/tasks/history-native.ts")>();
  return { ...original, queryRunEventsNative: vi.fn(original.queryRunEventsNative) };
});

const native = vi.mocked(queryRunEventsNative);
const REPO = path.resolve(import.meta.dirname, "..");
const built = process.env["MC_NATIVE_HISTORY_PATH"] ?? path.join(REPO, "target/native/mc-native.node");
// The CI rust job sets MC_REQUIRE_NATIVE=1 so a missing build fails there instead of skipping.
const requireNative = process.env["MC_REQUIRE_NATIVE"] === "1";

describe.skipIf(!existsSync(built) && !requireNative)("run events native parity", () => {
  const roots: string[] = [];
  const saved = { flag: process.env["MC_NATIVE_RUN_EVENTS"], file: process.env["MC_NATIVE_HISTORY_PATH"] };

  beforeAll(() => {
    if (!existsSync(built)) throw new Error(`MC_REQUIRE_NATIVE=1 but ${built} is missing. Run npm run native:build.`);
    process.env["MC_NATIVE_HISTORY_PATH"] = built;
  });
  afterEach(() => { native.mockClear(); });
  afterAll(async () => {
    restore("MC_NATIVE_RUN_EVENTS", saved.flag);
    restore("MC_NATIVE_HISTORY_PATH", saved.file);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  function restore(key: string, value: string | undefined): void {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  async function newRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "harness-runs-native-"));
    roots.push(root);
    await ensureHarnessRepository(root);
    return root;
  }

  const eventsFile = (root: string, runId: string) => path.join(root, "data", "runs", runId, "events.ndjson");

  /** Run `read` on both paths. `expectNative` says whether the native module must have answered. */
  async function bothRead(root: string, runId: string, since = 0, expectNative = true) {
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    const expected = await readRunEvents(root, runId, since);
    process.env["MC_NATIVE_RUN_EVENTS"] = "1";
    native.mockClear();
    const actual = await readRunEvents(root, runId, since);
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    expect(native.mock.results.at(-1)?.value !== null && native.mock.results.length > 0).toBe(expectNative);
    return { expected, actual };
  }

  async function collect(iterable: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
    const out: RunEvent[] = [];
    for await (const event of iterable) out.push(event);
    return out;
  }

  async function bothStream(root: string, runId: string, types?: RunEventType[], expectNative = true) {
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    const expected = await collect(streamRunEvents(root, runId, types));
    process.env["MC_NATIVE_RUN_EVENTS"] = "1";
    native.mockClear();
    const actual = await collect(streamRunEvents(root, runId, types));
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    expect(native.mock.results.at(-1)?.value !== null && native.mock.results.length > 0).toBe(expectNative);
    return { expected, actual };
  }

  /** Same parsed values, same key order, same -0: compare the re-serialised text and the objects. */
  function expectSame(actual: unknown[], expected: unknown[]): void {
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(actual).toEqual(expected);
  }

  async function writeTs(root: string, runId: string, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await appendRunEvent(root, runId, i % 3 === 0
        ? { type: "usage", usage: { inputTokens: i, outputTokens: 1 }, usageMode: "delta" }
        : { type: "text_delta", text: `line ${i} é 日本語 😀` });
    }
  }

  it("is off by default: the native module is not asked to load", async () => {
    const root = await newRoot();
    await writeTs(root, "r", 2);
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    expect(await readRunEvents(root, "r")).toHaveLength(2);
    expect(native.mock.results.every((r) => r.value === null)).toBe(true);
  });

  it("reads a missing run, an empty file and one line the same way", async () => {
    const root = await newRoot();
    for (const runId of ["missing"]) {
      const { expected, actual } = await bothRead(root, runId);
      expect(actual).toEqual(expected);
      expect(actual).toEqual([]);
    }
    await mkdir(path.dirname(eventsFile(root, "empty")), { recursive: true });
    await writeFile(eventsFile(root, "empty"), "");
    expect((await bothRead(root, "empty")).actual).toEqual([]);
    await writeTs(root, "one", 1);
    const { expected, actual } = await bothRead(root, "one");
    expectSame(actual, expected);
    expect(actual).toHaveLength(1);
  });

  it("reads 20,000 lines, with since, and streams them with a type filter", async () => {
    const root = await newRoot();
    const lines: string[] = [];
    for (let i = 1; i <= 20_000; i += 1) {
      lines.push(JSON.stringify({ seq: i, at: "2026-01-01T00:00:00.000Z", type: i % 4 === 0 ? "usage" : "text_delta", text: `t${i}`, usage: i % 4 === 0 ? { inputTokens: i } : undefined }));
    }
    await mkdir(path.dirname(eventsFile(root, "big")), { recursive: true });
    await writeFile(eventsFile(root, "big"), `${lines.join("\n")}\n`);
    for (const since of [0, 1, 19_999, 20_000, 5000.5]) {
      const { expected, actual } = await bothRead(root, "big", since);
      expectSame(actual, expected);
    }
    expect((await bothRead(root, "big")).actual).toHaveLength(20_000);
    const all = await bothStream(root, "big");
    expectSame(all.actual, all.expected);
    const usage = await bothStream(root, "big", ["usage"]);
    expectSame(usage.actual, usage.expected);
    expect(usage.actual).toHaveLength(5000);
  });

  it("matches TypeScript on a real writer file with a torn last line", async () => {
    const root = await newRoot();
    await writeTs(root, "torn", 10);
    await appendFile(eventsFile(root, "torn"), '{"seq":11,"at":"x","type":"text_delta","text":"cut off');
    const read = await bothRead(root, "torn");
    expectSame(read.actual, read.expected);
    expect(read.actual).toHaveLength(10);
    const stream = await bothStream(root, "torn");
    expectSame(stream.actual, stream.expected);
  });

  it("matches TypeScript on blank, whitespace, CRLF, bad and non-event lines", async () => {
    const root = await newRoot();
    const body = [
      '{"seq":1,"type":"raw"}',
      "",
      "   ",
      "not json",
      "{bad}",
      '{"seq":"2","type":"raw"}',
      "[1,2]",
      "null",
      "7",
      '"seq"',
      '{"type":"raw"}',
      '{"seq":3,"type":"raw"}\r',
      '\u00a0\u3000{"seq":4,"type":"raw"}\u2028',
      '\ufeff{"seq":5,"type":"raw"}',
      '\u0085{"seq":6,"type":"raw"}',
      '{"seq":7,"type":"raw"} {"seq":8}',
      '{"seq":9,"seq":10,"type":"raw"}',
      '{"se\\u0071":11,"type":"raw"}',
      '{"seq":12,"seq":"x","type":"raw"}',
      '{"seq":13,"type":"raw",}',
      '{"seq":14,\r"type":"raw"}',
      '{"seq":15,"type":"raw"}\r{"seq":16,"type":"raw"}',
      '{"seq":-1,"type":"raw"}',
      '{"seq":1e2,"type":"raw"}',
      '{"seq":0.5,"type":"raw"}',
      '{"seq":17,"type":"raw","text":"bad \u0001 control"}',
      '{"seq":18,"type":"raw","text":"\\ud800 lone surrogate"}',
      '{"seq":19,"type":"raw"}'
    ].join("\n");
    await mkdir(path.dirname(eventsFile(root, "mixed")), { recursive: true });
    await writeFile(eventsFile(root, "mixed"), body);
    for (const since of [0, 3, 10.5]) {
      const read = await bothRead(root, "mixed", since);
      expectSame(read.actual, read.expected);
    }
    const stream = await bothStream(root, "mixed");
    expectSame(stream.actual, stream.expected);
  });

  it("keeps every number form the way TypeScript reads it", async () => {
    const root = await newRoot();
    const numbers = '{"seq":1,"type":"raw","a":123456789012345680000,"b":18446744073709551616,"c":1.0,"d":-0,"e":1e21,"f":1E+2,"g":0.1e-6,"h":5e-324,"i":9007199254740993,"j":1e19,"k":-1.5E3,"l":0e0}';
    await mkdir(path.dirname(eventsFile(root, "num")), { recursive: true });
    await writeFile(eventsFile(root, "num"), `${numbers}\n`);
    const read = await bothRead(root, "num");
    expectSame(read.actual, read.expected);
    expect(Object.is((read.actual[0] as unknown as { d: number }).d, -0)).toBe(true);
    const stream = await bothStream(root, "num");
    expectSame(stream.actual, stream.expected);
  });

  it("keeps non-ASCII text, escapes, and invalid UTF-8 the way TypeScript decodes them", async () => {
    const root = await newRoot();
    await mkdir(path.dirname(eventsFile(root, "utf")), { recursive: true });
    const good = Buffer.from('{"seq":1,"type":"raw","text":"é 日本語 😀 \\ud83d\\ude00 \\u00e9 \\n \\"q\\""}\n');
    const bad = Buffer.concat([Buffer.from('{"seq":2,"type":"raw","text":"x'), Buffer.from([0xff, 0xc3, 0x28, 0xf0, 0x9f]), Buffer.from('y"}\n')]);
    await writeFile(eventsFile(root, "utf"), Buffer.concat([good, bad]));
    const read = await bothRead(root, "utf");
    expectSame(read.actual, read.expected);
    const stream = await bothStream(root, "utf");
    expectSame(stream.actual, stream.expected);
    expect(read.actual).toHaveLength(2);
  });

  it("falls back for a lone surrogate in the type field and for out-of-range numbers", async () => {
    const root = await newRoot();
    await mkdir(path.dirname(eventsFile(root, "odd")), { recursive: true });
    await writeFile(eventsFile(root, "odd"), '{"seq":1,"type":"\\ud800"}\n{"seq":2,"type":"raw"}\n');
    const first = await bothRead(root, "odd", 0, false);
    expectSame(first.actual, first.expected);
    await writeFile(eventsFile(root, "odd"), '{"seq":1e999,"type":"raw"}\n{"seq":2,"type":"raw"}\n');
    const second = await bothRead(root, "odd", 0, false);
    expectSame(second.actual, second.expected);
    expect(second.actual).toHaveLength(2);
  });

  it("feeds the usage aggregate the same totals", async () => {
    const root = await newRoot();
    await writeTs(root, "u", 30);
    await appendRunEvent(root, "u", { type: "usage", usage: { inputTokens: 100 }, usageMode: "cumulative" });
    await appendRunEvent(root, "u", { type: "usage", usage: { inputTokens: 250 }, usageMode: "cumulative" });
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    const expected = await aggregateUsageEventStream(streamRunEvents(root, "u"));
    process.env["MC_NATIVE_RUN_EVENTS"] = "1";
    native.mockClear();
    const actual = await aggregateUsageEventStream(streamRunEvents(root, "u", ["usage"]));
    delete process.env["MC_NATIVE_RUN_EVENTS"];
    expect(actual).toEqual(expected);
    expect(native.mock.results.some((r) => r.value !== null)).toBe(true);
  });

  it("answers a directory and an escaping symlink through TypeScript", async () => {
    const root = await newRoot();
    await mkdir(eventsFile(root, "dir"), { recursive: true });
    const dir = await bothRead(root, "dir", 0, false);
    expect(dir.actual).toEqual(dir.expected);
    const outside = await mkdtemp(path.join(tmpdir(), "harness-runs-outside-"));
    roots.push(outside);
    await writeFile(path.join(outside, "events.ndjson"), '{"seq":1,"type":"raw"}\n');
    await mkdir(path.join(root, "data", "runs", "link"), { recursive: true });
    await symlink(path.join(outside, "events.ndjson"), eventsFile(root, "link"));
    const link = await bothRead(root, "link", 0, false);
    expect(link.actual).toEqual(link.expected);
  });

  it("answers ids that escape the runs directory as TypeScript does", async () => {
    const root = await newRoot();
    for (const runId of ["../x", "a/b", ""]) {
      expect(await readRunEvents(root, runId)).toEqual([]);
    }
    process.env["MC_NATIVE_RUN_EVENTS"] = "1";
    for (const runId of ["../x", "a/b", ""]) {
      expect(await readRunEvents(root, runId)).toEqual([]);
    }
    delete process.env["MC_NATIVE_RUN_EVENTS"];
  });
});
