// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { FailedJobDetails } from "../src/ui/features/autonomy/failed-job.tsx";
import type { AutonomyJob } from "../src/ui/app/types.ts";

const api = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/overlays/toast.js", () => ({ toast: vi.fn() }));

const root = document.createElement("main");
const job = {
  id: "doc-gardening", title: "Documentation gardening", description: "Review docs",
  schedule: "every-1d", status: "active", runMode: "automatic", approvalPolicy: "read-only",
  lastStatus: "blocked", lastSummary: "No eligible model pool", lastRunAt: "2026-12-01T10:00:00Z",
  scope: "project", scopeId: "project-a"
} satisfies AutonomyJob;
const failure = {
  action: "run", reason: job.lastSummary, time: job.lastRunAt, history: [{ reason: job.lastSummary }],
  correction: "agents"
};

afterEach(() => {
  render(null, root);
  root.remove();
  vi.resetAllMocks();
});

it("shows the recorded reason and reuses the request after a lost response", async () => {
  let pending!: (value: unknown) => void;
  const response = new Promise(resolve => { pending = resolve; });
  api.mockImplementation((_path: string, options?: RequestInit) => options?.method === "POST"
    ? response : Promise.resolve(failure));
  await act(async () => { document.body.append(root); render(h(FailedJobDetails, { job, projectId: "project-a" }), root); });
  await act(async () => { await Promise.resolve(); });
  expect(root.textContent).toContain("No eligible model pool");
  expect(root.textContent).toContain("Agent settings");
  const button = root.querySelector<HTMLButtonElement>("button:last-child")!;
  expect(button.textContent).toBe("Run again");
  await act(async () => { button.click(); button.click(); });
  const posts = () => api.mock.calls.filter(([, options]) => options?.method === "POST");
  expect(posts()).toHaveLength(1);
  await act(async () => { pending(Promise.reject(Error("lost"))); });
  await act(async () => { await Promise.resolve(); });
  expect(root.textContent).toContain("response was lost");
  await act(async () => { await Promise.resolve(); });
  await act(async () => { [...root.querySelectorAll("button")].find(button => button.textContent === "Run again")!.click(); });
  expect(posts()).toHaveLength(2);
  expect(JSON.parse(posts()[0]![1].body).requestId).toBe(JSON.parse(posts()[1]![1].body).requestId);
});

it("rechecks a pause without a new failure timestamp", async () => {
  api.mockResolvedValueOnce(failure).mockResolvedValue({ ...failure, action: "paused" });
  await act(async () => { document.body.append(root); render(h(FailedJobDetails, { job }), root); });
  await act(async () => { await Promise.resolve(); });
  expect(root.textContent).toContain("Run again");
  await act(async () => { render(h(FailedJobDetails, { job: { ...job, status: "paused" } }), root); });
  await act(async () => { await Promise.resolve(); });
  expect(root.textContent).not.toContain("Run again");
  expect(root.textContent).toContain("Paused");
});
