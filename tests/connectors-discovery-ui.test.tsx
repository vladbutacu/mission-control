// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { renderToString } from "preact-render-to-string";
import { afterEach, expect, it, vi } from "vitest";
import { DetailPanel } from "../src/ui/features/connectors/connector-view-components.tsx";
import { TicketHeader } from "../src/ui/features/tasks/detail/header.tsx";
import { ticketSignal } from "../src/ui/features/tasks/detail/signal-state.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";

const fetchMock = vi.fn<typeof fetch>();
const navigate = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn());
vi.mock("@ui/app/router.js", () => ({ navigate }));
vi.mock("@ui/overlays/confirm.js", () => ({ confirm }));

const host = document.createElement("div");
afterEach(() => {
  act(() => render(null, host));
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const issue = { readiness: "ready", key: "gh:hello:1", title: "Repair pagination", url: "https://github.com/acme/hello/issues/1" };
const pr = { id: "local-pr", title: "Update node", url: "https://github.com/acme/hello/pull/2" };

async function mount() {
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => render(h(DetailPanel, {
    provider: { id: "github", displayName: "GitHub", tokenHint: "" },
    connection: {
      id: "gh", providerId: "github", authMethod: "token", status: "connected",
      config: {}, connectedAt: "2026-01-01"
    },
    projects: [], resources: [], syncing: false,
    handlers: {
      onConnectToken: vi.fn(), onConnectGh: vi.fn(), onDisconnect: vi.fn(), onSync: vi.fn(), onListChange: vi.fn()
    }
  }), host));
}

function button(label: string) {
  const match = [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label);
  expect(match, label).toBeDefined();
  return match!;
}

it("discovers without starting work, then starts only the chosen issue and opens its ticket", async () => {
  fetchMock.mockImplementation(async (input, init) => {
    if (String(input).endsWith("/issues?coverage=1")) return Response.json({ items: [], coverage: null });
    if (String(input).includes("/import?coverage=1")) return Response.json({
      items: [issue], coverage: { complete: true, reason: "complete", continuation: null, nextPage: null, issueLimit: false }
    });
    if (String(input).endsWith("/start")) {
      expect(JSON.parse(String(init?.body))).toEqual({ key: issue.key });
      return Response.json({ id: "local-1" });
    }
    return Response.json([]);
  });
  await mount();
  await vi.waitFor(() => expect(button("Sync issues").disabled).toBe(false));
  await act(async () => button("Sync issues").click());
  await vi.waitFor(() => expect(host.querySelector("a[href='" + issue.url + "']")?.textContent).toBe(issue.title));
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/start"))).toHaveLength(0);
  await act(async () => button("Start work").click());
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("task", "local-1"));
});

it("previews the PR plans and dismisses only the displayed IDs after confirmation", async () => {
  fetchMock.mockImplementation(async (input) =>
    Response.json(String(input).endsWith("/legacy-pr-plans") ? [pr] : []));
  await mount();
  await vi.waitFor(() => expect(host.querySelector("a[href='" + pr.url + "']")).toBeTruthy());
  confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await act(async () => button("Dismiss locally").click());
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/dismiss"))).toBe(false);
  await act(async () => button("Dismiss locally").click());
  expect(fetchMock).toHaveBeenCalledWith("/api/connectors/legacy-pr-plans/dismiss", expect.objectContaining({
    method: "POST", body: JSON.stringify({ ids: ["local-pr"] })
  }));
});

it("links the upstream issue and shows a failed closure on the ticket", () => {
  const task: HarnessTask = {
    id: "local-1", title: issue.title, description: "", agent: "codex", source: "github", links: [],
    upstream: { provider: "github", id: "1", project: "acme/hello", url: issue.url, error: "GitHub returned 403" },
    targets: [], messages: [], resolution: "completed", createdAt: "2026-01-01", updatedAt: "2026-01-01"
  };
  const header = renderToString(h(TicketHeader, { task, routing: null, signal: ticketSignal(task) }));
  expect(header).toContain('href="' + issue.url + '"');
  expect(header).toContain("GitHub returned 403");
});

it("reports pending upstream closure only after completion and merge", () => {
  const task: HarnessTask = {
    id: "local-1", title: issue.title, description: "", agent: "codex", source: "github", links: [],
    upstream: { provider: "github", id: "1", project: "acme/hello", url: issue.url },
    targets: [], messages: [], resolution: "completed", createdAt: "2026-01-01", updatedAt: "2026-01-01"
  };
  const header = () => renderToString(h(TicketHeader, { task, routing: null, signal: ticketSignal(task) }));
  expect(header()).toContain("Upstream closure pending");
  task.mergeRequest = { provider: "github", number: 2, url: pr.url, state: "open" };
  expect(header()).not.toContain("Upstream closure pending");
  task.mergeRequest.state = "merged";
  task.mergeRequest.mergedAt = "2026-01-02";
  expect(header()).toContain("Upstream closure pending");
});

it("keeps ambiguous or unsafe legacy ticket URLs out of the ticket header", () => {
  const task: HarnessTask = {
    id: "old", title: issue.title, description: "", agent: "codex", source: "github", links: [{ label: "#1", url: issue.url }],
    targets: [], messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01"
  };
  const header = () => renderToString(h(TicketHeader, { task, routing: null, signal: ticketSignal(task) }));
  expect(header()).toContain("Open in GitHub");
  task.links.push({ label: "#2", url: pr.url });
  expect(header()).not.toContain("Open in GitHub");
  task.links = [{ label: "#1", url: "https://github.com.evil.example/acme/hello/issues/1" }];
  expect(header()).not.toContain("Open in GitHub");
});
