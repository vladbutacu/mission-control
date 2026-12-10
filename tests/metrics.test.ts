import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import * as events from "../src/core/runs/events.ts";
import { expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { appendRunEvent } from "../src/core/runs/events.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { createServer } from "../src/server/app.ts";
import { metricsReport } from "../src/core/metrics/report.ts";
import type { HarnessRun } from "../src/core/types.ts";

const run: HarnessRun = {
  id: "a", taskId: "t", taskTitle: "Contract test", agent: "codex", status: "completed",
  stepId: "implement", projectId: "p", modelPoolId: "small", artifacts: [],
  startedAt: "2026-03-28T23:00:00Z", completedAt: "2026-03-28T23:02:00Z",
  metrics: { billing: "metered", workflow: "code-feature", retry: false }
};
const query = { from: "2026-03-29", to: "2026-03-29", tz: "Europe/Amsterdam" };

it("applies project, model and local calendar dates across daylight saving", () => {
  const report = metricsReport([
    run, { ...run, id: "b", projectId: "other" }, { ...run, id: "c", modelPoolId: "large" },
    { ...run, id: "d", startedAt: "2026-03-29T22:00:00Z" }
  ], [], new Map(), { ...query, project: "p", model: "small" });
  expect(report.total).toMatchObject({ runs: 1, median: 120000, spend: null, metered: 1, priced: 0 });
  expect(report.series.map(point => point.label)).toEqual(["2026-03-29"]);
});

it("credits the original author, keeps the first verdict and separates retries from rework", () => {
  const review = { ...run, id: "r", stepId: "review", modelPoolId: "reviewer",
    startedAt: "2026-03-30T09:00:00Z", review: { authorId: "a", approved: false, severities: ["high"] } };
  const report = metricsReport([
    { ...review, id: "r2", startedAt: "2026-03-31T09:00:00Z", review: { ...review.review, approved: true, severities: [] } },
    review, run, { ...run, id: "b", metrics: { ...run.metrics!, retry: true } }
  ], [], new Map([["a", { retries: 2, costUsd: 0 }]]), { ...query, model: "small" });
  expect(report.total).toMatchObject({ reviews: 1, passed: 0, rework: 1, findings: 1,
    retries: 2, workflowRetries: 1, spend: 0, priced: 1, metered: 2 });
});

it("returns bounded usage without exposing artifacts, and refreshes late cumulative reports", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "metrics-"));
  try {
    await ensureHarnessRepository(root);
    const app = createServer({ root, testMode: true });
    const created = await createRun(root, { taskId: "test", taskTitle: "Test", status: "completed",
      startedAt: run.startedAt, agent: "codex", artifacts: ["private-file"] });
    const fetchReport = () => request(app).get("/api/metrics").query(query).expect(200);
    for (const inputTokens of [10, 30]) {
      await appendRunEvent(root, created.id, { type: "usage", usageMode: "cumulative", usage: { inputTokens } });
      const response = await fetchReport();
      expect(response.body.total.inputTokens).toBe(inputTokens);
      expect(response.text).not.toContain("private-file");
    }
    await request(app).get("/api/metrics").query({ ...query, to: "2026-02-31" }).expect(400);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("estimates from launch rates only with complete counters and prefers reported USD", () => {
  const rates = { input: 4, output: 10 };
  const priced = { ...run, metrics: { ...run.metrics!, rates } };
  const report = (usage: { inputTokens?: number; outputTokens?: number; costUsd?: number }) =>
    metricsReport([priced], [], new Map([["a", usage]]), query).total;
  expect(report({ inputTokens: 500000, outputTokens: 100000 })).toMatchObject({ spend: 3, estimated: 1 });
  expect(report({ inputTokens: 500000 })).toMatchObject({ spend: null });
  expect(report({ inputTokens: 500000, outputTokens: 100000, costUsd: 2.5 }).spend).toBe(2.5);
});

it("counts first review separately when the same task is requeued into the same workflow", () => {
  const attempts = ["first", "second"].flatMap((execution, i) => [
    { ...run, id: execution, metrics: { ...run.metrics!, execution } },
    { ...run, id: "review-" + execution, stepId: "review",
      review: { authorId: execution, approved: i === 1, severities: [] } }
  ]);
  expect(metricsReport(attempts, [], new Map(), query).total).toMatchObject({ reviews: 2, passed: 1 });
});

it("only includes fully priced completed tasks and includes earlier retries in their cost", () => {
  const tasks = ["t", "missing"].map(id => ({
    id, title: id, description: "", source: "manual" as const, links: [], targets: [], messages: [], agent: "codex",
    createdAt: run.startedAt, updatedAt: run.startedAt, completedAt: run.completedAt!, resolution: "completed" as const
  }));
  const runs = [run, { ...run, id: "retry", startedAt: "2026-02-12T10:00:00Z" }, { ...run, id: "unpriced", taskId: "missing" }];
  const usage = new Map([["a", { costUsd: 1.25 }], ["retry", { costUsd: 0.5 }]]);
  expect(metricsReport(runs, tasks, usage, query).completion).toEqual({ covered: 1, completed: 2, average: 1.75 });
  expect(metricsReport(runs, tasks, usage, { ...query, model: "small" }).completion).toBeNull();
});

it("retries an unchanged usage file after one read failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "metrics-read-"));
  try {
    await ensureHarnessRepository(root);
    const app = createServer({ root, testMode: true });
    const created = await createRun(root, { taskId: "test", taskTitle: "Test", status: "completed",
      startedAt: run.startedAt, agent: "codex", artifacts: [] });
    await appendRunEvent(root, created.id, { type: "usage", usage: { outputTokens: 93 } });
    const spy = vi.spyOn(events, "streamRunEvents").mockImplementationOnce(() => {
      throw new Error("Temporarily unavailable");
    });
    const read = () => request(app).get("/api/metrics").query(query);
    expect((await read()).status).toBeGreaterThanOrEqual(400);
    expect((await read()).body.total?.outputTokens).toBe(93);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
