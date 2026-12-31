// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ticketSignal } from "../src/ui/features/tasks/detail/signal-state.ts";
import { liveness, ui } from "../src/ui/app/state.ts";
import type { AppState } from "../src/ui/app/types.ts";
import { initialState } from "../src/ui/data/route-state.ts";
import { readStatePages } from "../src/ui/data/state-pages.ts";
import { updateHomeView } from "../src/ui/features/home/page.tsx";
import { openToolConditions } from "../src/ui/features/home/tool-conditions.ts";
import { renderRail, updateChromeCounts } from "../src/ui/shell/layout.ts";

const globalJob = { id: "shared", jobId: "clickup-ticket-sync", label: "ClickUp ticket sync" };
const projectJob = { id: "scoped", jobId: "cleanup", label: "Example · cleanup", projectId: "p1" };
const previous = { data: ui.data, tasksReady: ui.tasksReady };

afterEach(() => {
  const root = document.getElementById("viewContent");
  if (root) render(null, root);
  document.body.replaceChildren();
  Object.assign(ui, previous);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountShell() {
  document.body.innerHTML = '<header id="appBar"><div class="status-pills"></div></header><nav id="appRail"></nav><main id="viewContent"></main>';
  ui.data = initialState([{ id: "p1", name: "Example" }, { id: "p2", name: "Other" }] as NonNullable<AppState["projects"]>);
}

function checkCount(count: number) {
  act(updateHomeView);
  updateChromeCounts();
  renderRail();
  expect(document.querySelectorAll(".queue-row")).toHaveLength(count);
  expect(document.querySelector(".home-head-count")?.textContent).toBe(count ? String(count) : undefined);
  expect(document.querySelector("#needChip")?.getAttribute("aria-label")).toBe(count ? count + " need you. Go to Home" : undefined);
  expect(document.querySelector('[data-tone="clear"]')?.textContent).toBe(count ? undefined : "All clear");
  expect(Boolean(document.querySelector(".home-clear"))).toBe(!count);
}

it("keeps the top bar, project rail and Home in sync through the last externally resolved review", async () => {
  mountShell();
  ui.tasksReady = false;
  updateChromeCounts();
  expect(document.querySelector(".status-pills")?.textContent).toContain("Loading tasks");
  ui.tasksReady = true;
  checkCount(0);
  const unassigned = document.querySelector('[data-project-id="~unassigned"]')!;
  expect(unassigned.querySelector(".label")?.textContent).toBe("Unassigned");
  expect(unassigned.querySelector("svg")).not.toBeNull();
  expect(document.querySelector(".rail-project")?.textContent).not.toContain("No open local tickets");
  ui.data!.jobReviews = [globalJob];
  checkCount(1);
  expect(document.querySelector('.rail-project-status [data-tone="need"]')).toBeNull();
  document.querySelector<HTMLButtonElement>("#needChip")!.focus();
  ui.data!.jobReviews = [globalJob, projectJob];
  checkCount(2);
  expect(document.activeElement?.id).toBe("needChip");
  expect(document.querySelectorAll('.rail-project-status [data-tone="need"]')).toHaveLength(1);
  expect(document.querySelector('.rail-project-status [data-tone="need"]')?.textContent).toContain("1 need you");

  const data = { tasks: [], inflightTaskIds: [], interactiveSessions: [] };
  vi.stubGlobal("fetch", async () => Response.json({
    data: { ...data, jobReviews: [projectJob] }, snapshot: "after-dashboard", part: 0, next: null
  }));
  const partial = await readStatePages(["tasks"], new AbortController().signal);
  ui.data = partial(ui.data!, ["tasks"]);
  checkCount(1);
  expect(document.querySelectorAll('.rail-project-status [data-tone="need"]')).toHaveLength(1);

  vi.stubGlobal("fetch", async () => Response.json({ data, snapshot: "after-cli", part: 0, next: null }));
  const merge = await readStatePages(["tasks"], new AbortController().signal);
  ui.data = merge(ui.data!, ["tasks"]);
  checkCount(0);
  expect(document.activeElement?.getAttribute("data-tone")).toBe("clear");
  expect(document.querySelector('.rail-project-status [data-tone="need"]')).toBeNull();
});

it("counts a plan, job review and tool warning with the same ID separately and excludes running work", () => {
  mountShell();
  ui.tasksReady = true;
  const updatedAt = "2026-01-01T00:00:00Z";
  const warnings = openToolConditions();
  warnings.push({ id: "shared", summary: "Tool unavailable", scope: {}, lastSeenAt: updatedAt,
    suggestedAction: { label: "Reconnect" } } as typeof warnings[number]);
  try {
    Object.assign(ui.data!, {
      tasks: [
        { id: "shared", title: "Plan", updatedAt, workflowRun: { planDecision: { status: "pending", version: 1 } } },
        { id: "running", title: "Active", updatedAt }
      ],
      workflows: [{ id: "sample", steps: {} }], inflightTaskIds: ["running"], jobReviews: [globalJob]
    });
    checkCount(3);
    expect(document.querySelector("#runningChip")?.getAttribute("aria-label")).toBe("1 running. Show list");
  } finally {
    warnings.pop();
  }
});

it("marks incomplete counts in both project and Unassigned navigation", async () => {
  mountShell();
  const { refreshBacklogCounts } = await import("../src/ui/shell/backlog-counts.ts");
  vi.stubGlobal("fetch", async () => Response.json({ projects: {}, unassigned: 7, partial: true }));
  await refreshBacklogCounts();
  renderRail();
  expect(document.querySelector('[data-project-id="~unassigned"]')?.getAttribute("aria-label")).toBe("Unassigned · partial");
  expect(document.querySelector('[data-project-id="p1"][data-project-tab="backlog"]')?.textContent).toBe("Backlog · partial");
});

it("counts each unresolved source once and keeps deferred sources out of Needs you", async () => {
  mountShell();
  ui.tasksReady = true;
  const { refreshBacklogCounts } = await import("../src/ui/shell/backlog-counts.ts");
  const source = { id: "one", account: "Acme", source: "https://github.com/acme/demo", provider: "github",
    connectionId: "a", reason: "unmatched", count: 15, deferred: false, signals: 0, examples: ["Setup"] };
  vi.stubGlobal("fetch", async () => Response.json({ projects: {}, unassigned: 30,
    groups: [source, { ...source, id: "two", deferred: true }] }));
  await refreshBacklogCounts();
  checkCount(1);
  expect(document.querySelector('[data-section="sources"]')?.textContent).toContain("15 imports");
  vi.stubGlobal("fetch", async () => Response.json({ projects: {}, unassigned: 30, groups: [] }));
  await refreshBacklogCounts();
  checkCount(0);
});

it("does not claim All clear after losing the backlog feed", async () => {
  mountShell();
  ui.tasksReady = true;
  const { refreshBacklogCounts } = await import("../src/ui/shell/backlog-counts.ts");
  vi.stubGlobal("fetch", async () => { throw Error("offline"); });
  await refreshBacklogCounts();
  act(updateHomeView);
  updateChromeCounts();
  expect(document.querySelector("#homeView")?.textContent).toContain("Imports unavailable");
  expect(document.querySelector('[data-tone="clear"]')).toBeNull();
});

it("keeps a progressing ticket in Running across turns and asks for attention only when stale", async () => {
  mountShell();
  ui.tasksReady = true;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  Object.assign(ui.data!, {
    tasks: [{ id: "active", title: "Active", links: [], startedAt: ago(371), updatedAt: ago(0), lastProgressAt: ago(0),
      currentActivity: "working", runId: "current", messages: [] }],
    runs: [{ id: "current", taskId: "active", startedAt: ago(1), status: "running" }],
    workflows: [{ id: "sample", steps: {} }], inflightTaskIds: ["active"]
  });
  const task = ui.data!.tasks[0]!;
  updateChromeCounts();
  expect(document.querySelector("#needChip")).toBeNull();
  expect(liveness(task)?.level).toBe("active");
  ui.data!.runs[0]!.startedAt = ago(30);
  updateChromeCounts();
  expect(document.querySelector("#needChip")).toBeNull();
  expect(liveness(task)).toMatchObject({ level: "long", text: expect.stringContaining("30m") });
  expect(ticketSignal(task).word).toBe("Running");
  expect(document.querySelector("#runningChip")?.getAttribute("aria-label")).toBe("1 running. Show list");
  const data = { tasks: [{ ...task, lastProgressAt: ago(3) }], inflightTaskIds: ["active"], interactiveSessions: [],
    activityThresholds: { staleMs: 120000, longRunMs: 1800000 } };
  vi.stubGlobal("fetch", async () => Response.json({ data, snapshot: "home", part: 0, next: null }));
  const merge = await readStatePages(["tasks"], new AbortController().signal);
  ui.data = merge({ ...ui.data!, runs: [] }, ["tasks"]);
  checkCount(1);
  expect(document.querySelector("#runningChip")).toBeNull();
  expect(ticketSignal(ui.data.tasks[0]!)).toMatchObject({ word: "Needs you", tone: "need", attn: "degraded" });
});
