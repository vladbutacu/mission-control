/**
 * One measured process. Spawned by scripts/bench/run.ts, never run by hand.
 * Prints one JSON line: import time, first call, repeat calls, peak RSS.
 */
import path from "node:path";
import { performance } from "node:perf_hooks";

import { assertBenchRoot } from "./fixture.ts";

export const OPS = ["import", "history-list", "history-scan", "tasks-list", "run-events"] as const;
export type BenchOp = (typeof OPS)[number];

export interface ChildResult {
  op: BenchOp;
  importMs: number;
  firstMs: number;
  repeatMs: number[];
  /** process.resourceUsage().maxRSS, kilobytes (libuv normalises macOS bytes to KB). */
  maxRssKb: number;
}

async function loadOp(op: BenchOp, root: string): Promise<() => Promise<unknown>> {
  switch (op) {
    case "import":
      await Promise.all([import("../../src/core/tasks/history.ts"), import("../../src/core/tasks/tasks.ts"), import("../../src/core/runs/events.ts")]);
      return async () => undefined;
    case "history-list": {
      const { listOperationalHistory } = await import("../../src/core/tasks/history.ts");
      return () => listOperationalHistory(root, { pageSize: 50 });
    }
    case "history-scan": {
      // Matches nothing, so the query walks the 16-segment cap.
      const { listOperationalHistory } = await import("../../src/core/tasks/history.ts");
      return () => listOperationalHistory(root, { pageSize: 50, q: "no-such-term-zzz" });
    }
    case "tasks-list": {
      const { listTasks } = await import("../../src/core/tasks/tasks.ts");
      return () => listTasks(root);
    }
    case "run-events": {
      const { readRunEvents } = await import("../../src/core/runs/events.ts");
      return () => readRunEvents(root, "run-bench", 0);
    }
  }
}

export async function measure(op: BenchOp, root: string, repeats: number): Promise<ChildResult> {
  const safeRoot = await assertBenchRoot(root);
  const t0 = performance.now();
  const call = await loadOp(op, safeRoot);
  const importMs = performance.now() - t0;
  const t1 = performance.now();
  await call();
  const firstMs = performance.now() - t1;
  const repeatMs: number[] = [];
  for (let i = 0; i < repeats; i++) {
    const start = performance.now();
    await call();
    repeatMs.push(performance.now() - start);
  }
  return { op, importMs, firstMs, repeatMs, maxRssKb: process.resourceUsage().maxRSS };
}

async function seedTasks(root: string, count: number): Promise<void> {
  const { createTask } = await import("../../src/core/tasks/tasks.ts");
  for (let i = 0; i < count; i++) {
    await createTask(await assertBenchRoot(root), { title: `Bench task ${i}`, description: "Fixture task.", source: "manual", workflowId: "bugfix" });
  }
}

if (/^child\.[jt]s$/.test(path.basename(process.argv[1] ?? ""))) {
  const [op, root, repeats] = process.argv.slice(2);
  if (op === "seed-tasks" && root) {
    await seedTasks(root, Number(repeats ?? 0));
  } else {
  if (!OPS.includes(op as BenchOp) || !root) throw new Error("usage: child.ts <op> <benchRoot> <repeats>");
  process.stdout.write(`${JSON.stringify(await measure(op as BenchOp, root, Number(repeats ?? 0)))}\n`);
  }
}
