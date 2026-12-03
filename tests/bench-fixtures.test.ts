import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BENCH_MARKER,
  SEGMENT_SIZE,
  assertBenchRoot,
  createBenchRoot,
  eventsForSegments,
  generateHistoryEvents,
  writeHistoryFixture
} from "../scripts/bench/fixture.ts";
import { childEnv, parseTimeRssMb } from "../scripts/bench/run.ts";
import { median, percentile } from "../scripts/bench/stats.ts";
import { listOperationalHistory } from "../src/core/tasks/history.ts";

describe("bench fixtures", () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const spec = { seed: 7, events: 600, tieGroupSize: 4, nonAsciiShare: 0.5 };

  it("generates the same events for the same seed and different ones for another", () => {
    expect(generateHistoryEvents(spec)).toEqual(generateHistoryEvents(spec));
    expect(generateHistoryEvents({ ...spec, seed: 8 })).not.toEqual(generateHistoryEvents(spec));
  });

  it("generates the requested event count, tie groups and non-ASCII share", () => {
    const events = generateHistoryEvents(spec);
    expect(events).toHaveLength(600);
    expect(new Set(events.map((event) => event.eventTime)).size).toBe(150);
    expect(new Set(events.map((event) => event.id)).size).toBe(600);
    const wide = events.filter((event) => /[^\u0020-\u007e]/.test(event.id)).length;
    expect(wide).toBeGreaterThan(200);
    expect(wide).toBeLessThan(400);
    expect(generateHistoryEvents({ ...spec, nonAsciiShare: 0 }).some((event) => /[^\u0020-\u007e]/.test(event.id))).toBe(false);
    expect(generateHistoryEvents({ ...spec, tieGroupSize: 1 }).map((event) => event.eventTime)).toHaveLength(600);
    expect(eventsForSegments(3)).toBe(3 * SEGMENT_SIZE);
  });

  it("makes tied ids that differ only by case or accent, where locale order and code-unit order disagree", () => {
    const events = generateHistoryEvents({ seed: 3, events: 400, tieGroupSize: 4, nonAsciiShare: 0, caseVariantTieIds: true });
    const groups = new Map<string, string[]>();
    for (const event of events) groups.set(event.eventTime, [...(groups.get(event.eventTime) ?? []), event.id]);
    expect(groups.size).toBe(100);
    let disagreeing = 0;
    for (const ids of groups.values()) {
      expect(ids.map((id) => id.split("-").at(-1)).sort()).toEqual(["A", "B", "a", "b"]);
      const byLocale = [...ids].sort((a, b) => b.localeCompare(a));
      const byCodeUnit = [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      if (byLocale.join() !== byCodeUnit.join()) disagreeing++;
    }
    expect(disagreeing).toBe(100);
    expect(new Set(events.map((event) => event.id)).size).toBe(400);
  });

  it("keeps ids unique when a tie group is larger than the variant list", () => {
    const events = generateHistoryEvents({ seed: 3, events: 60, tieGroupSize: 20, nonAsciiShare: 0, caseVariantTieIds: true });
    expect(new Set(events.map((event) => event.id)).size).toBe(60);
  });

  it("blanks HARNESS_ROOT in the environment of measured processes", () => {
    const previous = process.env["HARNESS_ROOT"];
    process.env["HARNESS_ROOT"] = "/operator/live/root";
    try {
      expect(childEnv()["HARNESS_ROOT"]).toBe("");
      expect(childEnv({ HARNESS_ROOT: "/tmp/mc-bench-x" })["HARNESS_ROOT"]).toBe("/tmp/mc-bench-x");
    } finally {
      if (previous === undefined) delete process.env["HARNESS_ROOT"];
      else process.env["HARNESS_ROOT"] = previous;
    }
  });

  it("rejects invalid specs", () => {
    expect(() => generateHistoryEvents({ ...spec, tieGroupSize: 0 })).toThrow();
    expect(() => generateHistoryEvents({ ...spec, nonAsciiShare: 2 })).toThrow();
    expect(() => generateHistoryEvents({ ...spec, events: -1 })).toThrow();
  });

  it("writes a fixture the real history query reads, returning a first page and a cursor", async () => {
    const root = await createBenchRoot();
    cleanup.push(root);
    await writeHistoryFixture(root, { ...spec, events: SEGMENT_SIZE * 2 + 10 });
    const first = await listOperationalHistory(root, { pageSize: 100 });
    expect(first.entries).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
  });

  it("accepts only roots the bench created", async () => {
    const root = await createBenchRoot();
    cleanup.push(root);
    await expect(assertBenchRoot(root)).resolves.toBeTruthy();

    // A temp dir with the right prefix but no marker.
    const unmarked = await mkdtemp(path.join(os.tmpdir(), "mc-bench-"));
    cleanup.push(unmarked);
    await expect(assertBenchRoot(unmarked)).rejects.toThrow(/marker/);

    // A marker alone does not make a directory outside the temp dir acceptable.
    const elsewhere = await mkdtemp(path.join(process.cwd(), "tmp-bench-test-"));
    cleanup.push(elsewhere);
    await writeFile(path.join(elsewhere, BENCH_MARKER), "x");
    await expect(assertBenchRoot(elsewhere)).rejects.toThrow(/outside/);

    // A nested directory inside a bench root is not itself a bench root.
    const nested = path.join(root, "nested");
    await mkdir(nested);
    await expect(assertBenchRoot(nested)).rejects.toThrow(/outside/);

    await expect(assertBenchRoot(path.join(os.tmpdir(), "mc-bench-does-not-exist"))).rejects.toThrow(/does not exist/);
    await expect(writeHistoryFixture(unmarked, spec)).rejects.toThrow(/marker/);
  });

  it("refuses the operator's HARNESS_ROOT even when it looks like a bench root", async () => {
    const root = await createBenchRoot();
    cleanup.push(root);
    const previous = process.env["HARNESS_ROOT"];
    process.env["HARNESS_ROOT"] = root;
    try {
      await expect(assertBenchRoot(root)).rejects.toThrow(/operator root/);
    } finally {
      if (previous === undefined) delete process.env["HARNESS_ROOT"];
      else process.env["HARNESS_ROOT"] = previous;
    }
  });

  it("reads peak RSS from macOS and Linux time output", () => {
    expect(parseTimeRssMb("  1.0 real\n  41943040  maximum resident set size\n")).toBe(40);
    expect(parseTimeRssMb("\tMaximum resident set size (kbytes): 20480\n")).toBe(20);
    expect(parseTimeRssMb("nothing here")).toBeNaN();
  });

  it("computes nearest-rank percentiles", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(median([])).toBeNaN();
  });
});
