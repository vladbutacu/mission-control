import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import request from "supertest";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { appendRunEvent, type RunEvent } from "../src/core/runs/events.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { createTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";

describe("task usage report API", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-task-usage-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reports per-run totals, metric coverage, and refreshed task totals without double-counting", async () => {
    const app = createServer({ root, testMode: true });
    const task = await createTask(root, {
      title: "Usage report",
      description: "Report usage from this task's runs.",
      source: "manual",
      links: []
    });
    const otherTask = await createTask(root, {
      title: "Other task",
      description: "This task's usage must stay separate.",
      source: "manual",
      links: []
    });
    const makeRun = (taskId: string) => {
      const projectId = taskId === task.id ? task.projectId : otherTask.projectId;
      return createRun(root, {
        taskId,
        ...(projectId ? { projectId } : {}),
        taskTitle: "Usage report",
        agent: "codex",
        status: "running",
        startedAt: new Date(0).toISOString(),
        artifacts: []
      });
    };
    const run1 = await makeRun(task.id);
    const run2 = await makeRun(task.id);
    const run3 = await makeRun(task.id);
    const otherRun = await makeRun(otherTask.id);

    const appendCumulative = (runId: string, usage: NonNullable<RunEvent["usage"]>, seq: number) =>
      appendRunEvent(root, runId, { type: "usage", usageMode: "cumulative", usage, at: new Date(seq).toISOString() });
    await appendCumulative(run1.id, { inputTokens: 100, outputTokens: 20, cachedInputTokens: 8 }, 1);
    await appendCumulative(run1.id, { inputTokens: 150, outputTokens: 40, cachedInputTokens: 10 }, 2);
    await appendCumulative(run1.id, { inputTokens: 150, outputTokens: 40, cachedInputTokens: 10 }, 3);
    await appendCumulative(run2.id, { inputTokens: 40, cachedInputTokens: 0 }, 4);
    await appendCumulative(otherRun.id, { inputTokens: 900, outputTokens: 800, cachedInputTokens: 700 }, 5);

    const first = await request(app).get(`/api/tasks/${task.id}/usage`).expect(200);
    expect(first.body.runs).toEqual(expect.arrayContaining([
      { runId: run1.id, usage: { inputTokens: 150, outputTokens: 40, cachedInputTokens: 10 } },
      { runId: run2.id, usage: { inputTokens: 40, cachedInputTokens: 0 } },
      { runId: run3.id, usage: {} }
    ]));
    expect(first.body.totals).toEqual({
      inputTokens: { value: 190, reportingRuns: 2, totalRuns: 3 },
      outputTokens: { value: 40, reportingRuns: 1, totalRuns: 3 },
      cachedInputTokens: { value: 10, reportingRuns: 2, totalRuns: 3 }
    });

    await appendCumulative(run1.id, { inputTokens: 220, outputTokens: 50, cachedInputTokens: 12 }, 6);
    const afterRefresh = await request(app).get(`/api/tasks/${task.id}/usage`).expect(200);
    const afterReload = await request(app).get(`/api/tasks/${task.id}/usage`).expect(200);
    expect(afterRefresh.body.runs.find((run: { runId: string }) => run.runId === run1.id)?.usage).toEqual({
      inputTokens: 220,
      outputTokens: 50,
      cachedInputTokens: 12
    });
    expect(afterRefresh.body.totals).toEqual({
      inputTokens: { value: 260, reportingRuns: 2, totalRuns: 3 },
      outputTokens: { value: 50, reportingRuns: 1, totalRuns: 3 },
      cachedInputTokens: { value: 12, reportingRuns: 2, totalRuns: 3 }
    });
    expect(afterReload.body.totals).toEqual(afterRefresh.body.totals);
  });

  it("opens historical tasks with no usage and reports every metric as unavailable", async () => {
    const app = createServer({ root, testMode: true });
    const task = await createTask(root, {
      title: "Historical",
      description: "No usage events were persisted.",
      source: "manual",
      links: []
    });
    const historicalRun = await createRun(root, {
      taskId: task.id,
      ...(task.projectId ? { projectId: task.projectId } : {}),
      taskTitle: task.title,
      agent: "codex",
      status: "completed",
      startedAt: new Date(0).toISOString(),
      artifacts: []
    });

    const response = await request(app).get(`/api/tasks/${task.id}/usage`).expect(200);
    expect(response.body.runs).toEqual([{ runId: historicalRun.id, usage: {} }]);
    expect(response.body.totals).toEqual({
      inputTokens: { value: null, reportingRuns: 0, totalRuns: 1 },
      outputTokens: { value: null, reportingRuns: 0, totalRuns: 1 },
      cachedInputTokens: { value: null, reportingRuns: 0, totalRuns: 1 }
    });
  });

  it("renders task totals, per-run counters, unavailable values, and metric coverage", async () => {
    const { h } = await import("preact");
    const { renderToString } = await import("preact-render-to-string");
    const { TaskUsageReportPanel } = await import("../src/ui/features/tasks/detail/usage-report.tsx");
    const html = renderToString(h(TaskUsageReportPanel, {
      state: {
        status: "ready",
        report: {
          runs: [
            { runId: "run-a", usage: { inputTokens: 0, outputTokens: 4, cachedInputTokens: 2 } },
            { runId: "run-b", usage: { inputTokens: 8 } }
          ],
          totals: {
            inputTokens: { value: 8, reportingRuns: 2, totalRuns: 2 },
            outputTokens: { value: 4, reportingRuns: 1, totalRuns: 2 },
            cachedInputTokens: { value: 2, reportingRuns: 1, totalRuns: 2 }
          }
        }
      },
      onRefresh: () => undefined
    }));

    expect(html).toContain("Task total");
    expect(html).toContain("run-a");
    expect(html).toContain("2 of 2 runs reported");
    expect(html).toContain("run-a</th><td>0</td>");
    expect(html).toContain("Unavailable");
    expect(html).toContain("Cached input");
  });

  it("labels runs without any token counters as unavailable", async () => {
    const { h } = await import("preact");
    const { renderToString } = await import("preact-render-to-string");
    const { TaskUsageReportPanel } = await import("../src/ui/features/tasks/detail/usage-report.tsx");
    const html = renderToString(h(TaskUsageReportPanel, {
      state: {
        status: "ready",
        report: {
          runs: [{ runId: "historical-run", usage: {} }],
          totals: {
            inputTokens: { value: null, reportingRuns: 0, totalRuns: 1 },
            outputTokens: { value: null, reportingRuns: 0, totalRuns: 1 },
            cachedInputTokens: { value: null, reportingRuns: 0, totalRuns: 1 }
          }
        }
      },
      onRefresh: () => undefined
    }));

    expect(html).toContain("Usage unavailable. No token telemetry was reported.");
  });
});
