import { metricsReport, validDate } from "../../../core/metrics/report.ts";
import type { HarnessMessage, HarnessTask } from "@ui/app/types.js";
import type { DemoContext } from "./backend.js";
import { type DemoRequest, type DemoResponse, bodyOf, fail, ok } from "./routes-shared.js";

const ARTIFACT = [
  "# Upgrade guide: 0.16 to 0.17",
  "",
  "Most projects upgrade with no change. Four things need your attention.",
  "",
  "## Breaking changes",
  "",
  "| Change | What to do |",
  "| --- | --- |",
  "| The `--port` flag is now `--listen` | Rename it in your start script |",
  "| Config files move to `.northwind/` | Run `northwind migrate` once |",
  "| Tokens expire after 30 days | Rotate tokens that are older |",
  "| Node 18 is no longer supported | Use Node 20 or newer |",
  "",
  "## Check it worked",
  "",
  "Run `northwind doctor`. It prints one line per check and exits with 0 when all pass."
].join("\n");

function find(ctx: DemoContext, id: string): HarnessTask {
  const task = ctx.state.tasks.find((t) => t.id === id);
  if (!task) throw new Error("Ticket not found.");
  return task;
}

function touch(ctx: DemoContext, task: HarnessTask): void {
  task.updatedAt = new Date(ctx.now()).toISOString();
}

function say(ctx: DemoContext, task: HarnessTask, author: HarnessMessage["author"], body: string, stepId?: string): void {
  task.messages.push({ id: ctx.nextId("msg"), author, body, createdAt: new Date(ctx.now()).toISOString(), ...(stepId ? { stepId } : {}) });
}

function setRunning(ctx: DemoContext, task: HarnessTask, on: boolean): void {
  const ids = new Set(ctx.state.inflightTaskIds ?? []);
  if (on) {
    ids.add(task.id);
    task.startedAt = new Date(ctx.now()).toISOString();
    task.lastProgressAt = task.startedAt;
    task.currentActivity = "reading the project";
  } else {
    ids.delete(task.id);
  }
  ctx.state.inflightTaskIds = [...ids];
}

/** Work a made-up agent "does" for a few seconds, then ends with a message. */
function work(ctx: DemoContext, task: HarnessTask, reply: string, stepId?: string): void {
  setRunning(ctx, task, true);
  ctx.later(4000, () => {
    setRunning(ctx, task, false);
    say(ctx, task, "agent", reply, stepId);
    touch(ctx, task);
    ctx.emit();
  });
}

export function handleTask(ctx: DemoContext, req: DemoRequest): DemoResponse | null {
  const { method, path } = req;
  if (method === "GET" && path === "/api/metrics") {
    const query = Object.fromEntries(req.query);
    const from = query["from"] ?? "", to = query["to"] ?? "";
    const days = (Date.parse(to) - Date.parse(from)) / 86400000;
    if (!validDate(from) || !validDate(to) || days < 0 || days >= 366) return fail(400, "Choose a date range of 1 to 366 days.");
    const { tasks, runs } = ctx.state;
    const projects = new Map(tasks.map(task => [task.id, task.projectId]));
    const samples = runs.map(run => {
      const projectId = projects.get(run.taskId);
      return projectId ? { ...run, projectId } : run;
    });
    return ok(metricsReport(samples, tasks, new Map(), query));
  }
  if (method === "GET" && /^\/api\/tasks\/[^/]+\/retry-preview$/.test(path)) return ok(null);

  const refreshPr = /^\/api\/tasks\/([^/]+)\/refresh-pr$/.exec(path);
  if (refreshPr && method === "POST") {
    const task = find(ctx, decodeURIComponent(refreshPr[1]!));
    const request = task.mergeRequest;
    if (!request) return ok({ outcome: "skipped" });
    if (request.state === "merged" || request.mergedAt) return ok({ outcome: "merged" });
    const checkedAt = new Date(ctx.now()).toISOString();
    task.mergeRequest = { ...request, checkedAt };
    if (task.forgeReview) task.forgeReview = { ...task.forgeReview, checkedAt };
    touch(ctx, task);
    ctx.emit();
    return ok({ outcome: request.state ?? "open" });
  }

  let m = /^\/api\/tasks\/([^/]+)\/(approve-plan|request-plan-changes|acknowledge-artifact|messages|cancel|resume|requeue|approve)$/.exec(path);
  if (m && method === "POST") {
    const task = find(ctx, decodeURIComponent(m[1]!));
    const body = bodyOf(req);
    const run = task.workflowRun;
    switch (m[2]) {
      case "approve-plan": {
        if (!run?.planDecision || run.planDecision.status !== "pending") return fail(400, "No plan is waiting for review.");
        run.planDecision = { ...run.planDecision, status: "approved", resolvedAt: new Date(ctx.now()).toISOString() };
        run.planDecisionHistory = [...(run.planDecisionHistory ?? []), run.planDecision];
        run.stepApprovals["plan_gate"] = { stepId: "plan_gate", status: "approved", approvedAt: new Date(ctx.now()).toISOString() };
        run.completedSteps = [...new Set([...run.completedSteps, "plan_gate"])];
        run.currentStepId = "implement";
        task.approvedAt = new Date(ctx.now()).toISOString();
        work(ctx, task, "The change is written and the checks pass. This is a demo, so no pull request is opened.", "implement");
        break;
      }
      case "request-plan-changes": {
        if (!run?.planDecision) return fail(400, "No plan is waiting for review.");
        const feedback = typeof body["feedback"] === "string" ? body["feedback"] : "";
        run.planDecision = { ...run.planDecision, status: "changes_requested", resolvedAt: new Date(ctx.now()).toISOString(), feedback };
        run.planDecisionHistory = [...(run.planDecisionHistory ?? []), run.planDecision];
        run.currentStepId = "plan";
        say(ctx, task, "operator", feedback || "Please revise the plan.");
        work(ctx, task, "I revised the plan with your notes. In the real app it comes back for another review.", "plan");
        break;
      }
      case "acknowledge-artifact":
        if (task.artifactHandoff) task.artifactHandoff = { ...task.artifactHandoff, status: "acknowledged", acknowledgedAt: new Date(ctx.now()).toISOString() };
        break;
      case "messages": {
        const text = typeof body["body"] === "string" ? body["body"] : typeof body["message"] === "string" ? body["message"] : "";
        if (!text.trim()) return fail(400, "Write a message first.");
        say(ctx, task, "operator", text, run?.currentStepId);
        work(ctx, task, "Thanks, that helps. In the real app I would plan around this now. The demo stops here.", run?.currentStepId);
        break;
      }
      case "cancel":
        task.resolution = "cancelled";
        setRunning(ctx, task, false);
        break;
      case "resume":
      case "requeue":
      case "approve":
        delete task.pausedAt;
        delete task.interruptedAt;
        delete task.blockedReason;
        work(ctx, task, "Picked up where it stopped. This is a demo, so the work ends here.", run?.currentStepId);
        break;
    }
    touch(ctx, task);
    ctx.emit();
    return ok({});
  }

  if (path === "/api/tasks/delete" && method === "POST") {
    const ids = new Set(Array.isArray(bodyOf(req)["ids"]) ? (bodyOf(req)["ids"] as string[]) : []);
    ctx.state.tasks = ctx.state.tasks.filter((t) => !ids.has(t.id));
    ctx.emit();
    return ok({ deleted: ids.size, failures: [] });
  }

  m = /^\/api\/tasks\/([^/]+)$/.exec(path);
  if (m && method === "DELETE") {
    const id = decodeURIComponent(m[1]!);
    ctx.state.tasks = ctx.state.tasks.filter((t) => t.id !== id);
    ctx.emit();
    return ok({});
  }

  // Per-step choices (agent, effort, model) are accepted and forgotten: the demo runs no real agent.
  m = /^\/api\/tasks\/([^/]+)\/(stage-agents|stage-effort|stage-model-pools|stage-reasoning-exceptions)\//.exec(path);
  if (m && method !== "GET") return ok({});

  m = /^\/api\/tasks\/([^/]+)\/(usage|history)$/.exec(path);
  if (m && method === "GET") {
    if (m[2] === "history") return ok({ entries: [], pageSize: 100, nextCursor: null });
    const task = find(ctx, decodeURIComponent(m[1]!));
    const runs = ctx.state.runs.filter((r) => r.taskId === task.id).map((r) => ({ runId: r.id, usage: {} }));
    const none = { value: null, reportingRuns: 0, totalRuns: runs.length };
    return ok({ runs, totals: { inputTokens: none, outputTokens: none, cachedInputTokens: none } });
  }

  m = /^\/api\/runs\/([^/]+)\/(tail|routing|artifacts\/.+|kill)$/.exec(path);
  if (m) {
    if (m[2] === "tail") return ok({ size: 0, chunk: "" });
    if (m[2]!.startsWith("artifacts/")) return { status: 200, text: ARTIFACT };
    if (m[2] === "kill") return ok({});
    const run = ctx.state.runs.find((r) => r.id === decodeURIComponent(m![1]!));
    return ok(run?.routingDecision ?? null);
  }
  return null;
}
