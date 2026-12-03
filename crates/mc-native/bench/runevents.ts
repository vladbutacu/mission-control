// Latency of one run-events read: TypeScript reader vs the in-process native module, same files.
// Run after `npm run native:build`:  npm run bench:runevents -- [runs]
// Builds disposable roots under the OS temp dir; never touches HARNESS_ROOT.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { readRunEvents, streamRunEvents } from "../../../src/core/runs/events.ts";
import { aggregateUsageEventStream } from "../../../src/core/runs/usage-aggregate.ts";

const runs = Number(process.argv[2] ?? 100);
process.env["MC_NATIVE_HISTORY_PATH"] = path.resolve(import.meta.dirname, "../../../target/native/mc-native.node");

function lines(count: number): string {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    out.push(JSON.stringify(i % 5 === 0
      ? { seq: i, at: "2026-01-01T00:00:00.000Z", type: "usage", usage: { inputTokens: i, outputTokens: 3 }, usageMode: "delta" }
      : { seq: i, at: "2026-01-01T00:00:00.000Z", type: "text_delta", text: `Straße ${i} 日本語 `.repeat(3) }));
  }
  return `${out.join("\n")}\n`;
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return { median: at(0.5), p95: at(0.95) };
}
const fmt = (n: number) => n.toFixed(2).padStart(8);

async function time(fn: () => Promise<unknown>): Promise<number[]> {
  for (let i = 0; i < 5; i++) await fn();
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await fn();
    out.push(performance.now() - start);
  }
  return out;
}

const root = await mkdtemp(path.join(os.tmpdir(), "mc-runevents-bench-"));
try {
  console.log(`runs=${runs} node=${process.version} ${process.platform}/${process.arch} cpus=${os.cpus()[0]?.model}`);
  console.log("\n| lines | bytes | query | TS median | TS p95 | native median | native p95 | native/TS (median) |\n|---:|---:|---|---:|---:|---:|---:|---:|");
  for (const count of [1000, 20_000, 100_000]) {
    const id = `run-${count}`;
    const text = lines(count);
    await mkdir(path.join(root, "data", "runs", id), { recursive: true });
    await writeFile(path.join(root, "data", "runs", id, "events.ndjson"), text);
    const queries: Array<[string, () => Promise<unknown>]> = [
      ["read all (since 0)", () => readRunEvents(root, id)],
      ["read tail (since count-50)", () => readRunEvents(root, id, count - 50)],
      ["usage totals (stream)", () => aggregateUsageEventStream(streamRunEvents(root, id, ["usage"]))]
    ];
    for (const [name, fn] of queries) {
      delete process.env["MC_NATIVE_RUN_EVENTS"];
      const ts = stats(await time(fn));
      process.env["MC_NATIVE_RUN_EVENTS"] = "1";
      const nat = stats(await time(fn));
      console.log(`| ${count} | ${text.length} | ${name} | ${fmt(ts.median)} | ${fmt(ts.p95)} | ${fmt(nat.median)} | ${fmt(nat.p95)} | ${(nat.median / ts.median).toFixed(1)}x |`);
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
