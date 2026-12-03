// Latency of one history page: TypeScript scan vs the in-process native module, same fixtures.
// Run after `npm run native:build`:  npm run bench:native -- [runs]
// Builds disposable roots under the OS temp dir with the real index writer; never touches HARNESS_ROOT.
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { ensureHarnessRepository } from "../../../src/core/bootstrap/repository.ts";
import { writeJsonFile } from "../../../src/core/infra/fs.ts";
import { listOperationalHistory } from "../../../src/core/tasks/history.ts";

const runs = Number(process.argv[2] ?? 200);
const file = path.resolve(import.meta.dirname, "../../../target/native/mc-native.node");
process.env["MC_NATIVE_HISTORY_PATH"] = file;
const binding = createRequire(import.meta.url)(file) as { historyPage(request: string): string };

const summaries = ["Straße gebaut", "ÄRGER im Build", "plain text", "Deploy shipped", "Merged the branch"];
function events(count: number) {
  const base = Date.UTC(2026, 0, 1);
  return Array.from({ length: count }, (_, i) => ({
    id: `evt-${String(i).padStart(7, "0")}`,
    eventTime: new Date(base + Math.floor(i / 3) * 60_000).toISOString(),
    actor: ["Ada", "bob", "Ünal"][i % 3], action: ["run_started", "step_approved", "merge"][i % 3],
    outcome: "success", summary: summaries[i % summaries.length], taskId: `task-${i % 50}`, taskTitle: `Task ${i % 50}`
  }));
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return { median: at(0.5), p95: at(0.95) };
}
const fmt = (n: number) => n.toFixed(2).padStart(8);

async function time(fn: () => Promise<unknown>): Promise<number[]> {
  for (let i = 0; i < 5; i++) await fn(); // warm up
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await fn();
    out.push(performance.now() - start);
  }
  return out;
}

const queries: Array<[string, Parameters<typeof listOperationalHistory>[1]]> = [
  ["first page (50)", {}],
  ["worst case: no match, 16 segments", { q: "no-such-text" }],
  ["filtered: actor+q", { actor: "ada", q: "straße" }]
];

console.log(`runs=${runs} node=${process.version} ${os.platform()}/${os.arch()} cpus=${os.cpus()[0]?.model}`);

// Call overhead: one napi call with an empty page (no segments, no file reads), in microseconds.
const empty = JSON.stringify({ root: os.tmpdir(), segments: [], pageSize: 5, maxSegments: 16, filters: {} });
const overhead: number[] = [];
for (let i = 0; i < 1000 + runs * 10; i++) {
  const start = performance.now();
  binding.historyPage(empty);
  if (i >= 1000) overhead.push((performance.now() - start) * 1000);
}
console.log(`napi call, empty page: median ${stats(overhead).median.toFixed(1)} us  p95 ${stats(overhead).p95.toFixed(1)} us`);

console.log("\n| events | segments | query | TS median | TS p95 | native median | native p95 | native/TS (median) |\n|---:|---:|---|---:|---:|---:|---:|---:|");
for (const count of [1_000, 10_000, 100_000]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mc-history-bench-"));
  try {
    await ensureHarnessRepository(root);
    await writeJsonFile(root, "data/state/history-events.json", { version: 1, events: events(count) });
    await listOperationalHistory(root, {}); // builds the index with the real writer
    for (const [name, query] of queries) {
      delete process.env["MC_NATIVE_HISTORY"];
      const ts = stats(await time(() => listOperationalHistory(root, query)));
      process.env["MC_NATIVE_HISTORY"] = "1";
      const nat = stats(await time(() => listOperationalHistory(root, query)));
      console.log(`| ${count} | ${Math.ceil(count / 256)} | ${name} | ${fmt(ts.median)} | ${fmt(ts.p95)} | ${fmt(nat.median)} | ${fmt(nat.p95)} | ${(nat.median / ts.median).toFixed(1)}x |`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
