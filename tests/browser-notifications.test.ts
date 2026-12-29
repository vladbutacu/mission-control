import { describe, expect, it, vi } from "vitest";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";

import {
  createBrowserNotificationController,
  dispatchNotificationSettings,
  dispatchNotificationTask,
  notificationRequestsFor,
  type BrowserNotificationEnvironment,
  type NotificationRequest
} from "../src/ui/features/home/browser-notifications.ts";
import type { ProviderConditionEntry, ProviderConditionSnapshot } from "../src/core/agents/provider-conditions.ts";
import { NotificationControl, alertsView } from "../src/ui/features/home/notification-control.tsx";
import type { HarnessTask, AutonomyJob } from "../src/ui/app/types.ts";

function task(id: string, extra: Record<string, unknown> = {}): HarnessTask {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    agent: "codex",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra
  } as HarnessTask;
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); }
  };
}

function environment(overrides: Partial<BrowserNotificationEnvironment> = {}) {
  const shown: Array<{ request: NotificationRequest; onClick: (() => void) | undefined }> = [];
  let permission: "default" | "granted" | "denied" | "unsupported" = "granted";
  let hidden = true;
  const listeners = new Set<(permission: "default" | "granted" | "denied" | "unsupported") => void>();
  const env: BrowserNotificationEnvironment = {
    storage: memoryStorage(),
    getPermission: () => permission,
    requestPermission: async () => permission === "unsupported" ? "denied" : permission,
    isHidden: () => hidden,
    focus: () => undefined,
    runExclusive: async (_key, operation) => operation(),
    show: (request, onClick) => { shown.push({ request, onClick }); },
    subscribePermission: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    ...overrides
  };
  return {
    env,
    shown,
    setPermission: (value: "default" | "granted" | "denied" | "unsupported") => {
      permission = value;
      for (const listener of listeners) listener(value);
    },
    setHidden: (value: boolean) => { hidden = value; }
  };
}

const plan = task("plan-1", {
  workflowRun: {
    workflowId: "code-feature",
    currentStepId: "plan_gate",
    completedSteps: [],
    stepApprovals: {},
    planDecision: { version: 3, policyRevision: 1, status: "pending", createdAt: "2026-12-01T00:00:00.000Z", reason: "Review the plan", openDecision: null }
  }
});
const forge = task("forge-2", {
  forgeReview: {
    provider: "github", number: 42, url: "https://github.com/acme/app/pull/42", status: "ready",
    headRevision: "sha-2", draft: false, checkedAt: "2026-12-01T00:00:00.000Z"
  }
});
const artifact = task("artifact-3", {
  resolution: "completed",
  artifactHandoff: { version: 4, runId: "run-4", stepId: "write", file: "summary.md", status: "pending", createdAt: "2026-12-01T00:00:00.000Z" }
});

describe("browser notifications", () => {
  it("renders nothing where the browser has no notifications, and a named switch elsewhere", () => {
    expect(renderToString(h(NotificationControl, {}))).toBe("");
  });

  it("dispatches notification clicks on the event target used by app navigation", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("CustomEvent", class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail; }
    });
    vi.stubGlobal("document", { dispatchEvent });

    dispatchNotificationTask("plan-1");

    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: "harness:open-task",
      detail: { taskId: "plan-1" }
    }));
    vi.unstubAllGlobals();
  });

  it("creates actionable requests keyed to plan, forge, and final artifact revisions", () => {
    expect(notificationRequestsFor([plan, forge, artifact])).toMatchObject([
      { id: "plan-1:plan:3", taskId: "plan-1", kind: "plan", title: "Plan v3 needs review" },
      { id: "forge-2:forge:sha-2", taskId: "forge-2", kind: "forge", title: "Pull request #42 is ready for review" },
      { id: "artifact-3:artifact:4", taskId: "artifact-3", kind: "artifact", title: "Deliverable v4 needs review" }
    ]);
  });

  it("delivers tool-only provider warnings to Settings without requiring a task id", async () => {
    const condition = {
      id: "episode-1",
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-01T00:00:00.000Z",
      severity: "warning",
      summary: "Claude authentication failed.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" },
      state: "open",
      firstSeenAt: "2026-12-01T00:00:00.000Z",
      lastSeenAt: "2026-12-01T00:00:00.000Z",
      read: false
    } as ProviderConditionEntry;
    expect(notificationRequestsFor([], [
      { ...condition, state: "resolved" }, { ...condition, dismissed: true }
    ])).toEqual([]);
    const snapshot: ProviderConditionSnapshot = {
      entries: [condition], unreadCount: 1, totalCount: 1, pageSize: 50, nextCursor: null
    };
    const first = Array.from({ length: 50 }, (_, i) => ({ ...condition, id: "seen-" + i, read: true }));
    const runtime = environment({ listProviderConditions: async cursor => cursor === "next"
      ? snapshot : { ...snapshot, entries: first, totalCount: 51, nextCursor: "next" } });
    const openSettings = vi.fn();
    const controller = createBrowserNotificationController(runtime.env, vi.fn(), openSettings);
    await controller.enable();
    await controller.sync([]);

    expect(runtime.shown[0]?.request).toMatchObject({
      id: "episode-1", kind: "provider-condition", target: "settings", title: "Claude authentication failed."
    });
    runtime.shown[0]?.onClick?.();
    expect(openSettings).toHaveBeenCalledOnce();
  });

  it("dispatches taskless provider notification clicks to the Settings event", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("CustomEvent", class {
      type: string;
      constructor(type: string) { this.type = type; }
    });
    vi.stubGlobal("document", { dispatchEvent });
    dispatchNotificationSettings();
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "harness:open-settings" }));
    vi.unstubAllGlobals();
  });

  it("requires opt-in and background visibility, and deduplicates a revision across controller instances", async () => {
    const storage = memoryStorage();
    const first = environment({ storage });
    const second = environment({ storage });
    const a = createBrowserNotificationController(first.env, vi.fn());
    const b = createBrowserNotificationController(second.env, vi.fn());

    a.sync([plan]);
    expect(first.shown).toHaveLength(0);
    await a.enable();
    await b.enable();
    first.setHidden(false);
    a.sync([plan]);
    expect(first.shown).toHaveLength(0);
    first.setHidden(true);
    a.sync([plan]);
    b.sync([plan]);

    expect(first.shown).toHaveLength(1);
    expect(second.shown).toHaveLength(0);
  });

  it("keeps OS delivery disabled when cross-tab locking is unavailable", async () => {
    const runtime = environment();
    const { runExclusive: _runExclusive, ...withoutLocks } = runtime.env;
    const requestPermission = vi.fn(async () => "granted" as const);
    const controller = createBrowserNotificationController({ ...withoutLocks, requestPermission }, vi.fn());

    await controller.enable();
    await controller.sync([plan]);

    expect(requestPermission).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ enabled: false, coordinationAvailable: false });
    expect(alertsView(controller.getState())).toBe("blocked");
    expect(runtime.shown).toHaveLength(0);
  });

  it("requests permission from enable, reflects revocation, and navigates to the task on click", async () => {
    const runtime = environment();
    runtime.setPermission("default");
    const requestPermission = vi.fn(async () => {
      runtime.setPermission("granted");
      return "granted" as const;
    });
    const openTask = vi.fn();
    const controller = createBrowserNotificationController({ ...runtime.env, requestPermission }, openTask);
    await controller.enable();
    expect(requestPermission).toHaveBeenCalledOnce();
    await controller.sync([forge]);

    expect(runtime.shown).toHaveLength(1);
    runtime.shown[0]?.onClick?.();
    expect(openTask).toHaveBeenCalledWith("forge-2");

    runtime.setPermission("denied");
    expect(controller.getState()).toMatchObject({ enabled: false, permission: "denied" });
    controller.sync([artifact]);
    expect(runtime.shown).toHaveLength(1);
  });
});

it("alerts once per job attempt and opens its project for review", async () => {
  const { env, shown } = environment();
  const openJob = vi.fn();
  const controller = createBrowserNotificationController(env, vi.fn(), vi.fn(), openJob);
  await controller.enable();
  const review = { id: "attempt-1", jobId: "project-self-improvement", projectId: "proj-a", label: "Self-improvement in A" };
  await controller.sync([], [review]);
  await controller.sync([], [review]);
  expect(shown.map(item => item.request.kind)).toEqual(["job-review"]);
  shown[0]!.onClick?.();
  expect(openJob).toHaveBeenCalledWith(review);
  const connector = { id: "attempt-2", jobId: "clickup-ticket-sync", label: "ClickUp" };
  await controller.sync([], [connector]);
  shown[1]!.onClick?.();
  expect(openJob).toHaveBeenCalledWith(connector);
});

vi.mock("@ui/app/router.js", () => ({ navigate: vi.fn() }));

it("renders job status and disables repeat dispatch until reviewed", async () => {
  const { AutonomyJobRow } = await import("../src/ui/features/autonomy/page.tsx");
  const job = {
    id: "project-self-improvement", title: "Self-improvement", description: "Review project",
    scope: "project" as const, scopeId: "proj-a", approvalPolicy: "read-only", status: "active",
    schedule: "every-1d", runMode: "automatic"
  };
  const render = (state: Partial<AutonomyJob>) =>
    renderToString(h(AutonomyJobRow, { job: { ...job, ...state }, scopeId: "proj-a" }));
  expect(render({ isRunning: true })).toContain("Running");
  expect(render({ lastStatus: "blocked" })).toContain("Failed");
  const review = render({ needsReview: true, reviewId: "attempt" });
  expect(review).toContain("Awaiting review");
  expect(review).toMatch(/<button[^>]*>Review<\/button>/);
  expect(review).not.toContain("jobs inspect");
  expect(render({ needsReview: true })).toContain("Review unavailable");
  expect(review).toMatch(/data-run-job="project-self-improvement"[^>]*disabled/);
});
