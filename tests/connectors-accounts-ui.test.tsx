// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLSelectElement, HTMLButtonElement, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectorConnection, ConnectorsState } from "../src/core/types.ts";
import { ConnectorsPanel } from "../src/ui/features/connectors/page.tsx";

const { data, api } = vi.hoisted(() => ({
  data: {
    connectors: {} as ConnectorsState,
    projects: [{ id: "p", name: "Portal" }, { id: "q", name: "Queue" }, { id: "r", name: "Reports" }]
  },
  api: vi.fn(async (url: string): Promise<unknown> => url.endsWith("/issues?coverage=1") ? { items: [], coverage: null } : [])
}));
vi.mock("@ui/app/state.js", () => ({ ui: { data } }));
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/app/router.js", () => ({ parseHash: () => ({ query: new URLSearchParams() }) }));
vi.mock("@ui/overlays/toast.js", () => ({ toast: vi.fn(), errorToast: vi.fn() }));

const host = document.createElement("div");
document.body.append(host);
afterEach(() => {
  act(() => render(null, host));
  vi.clearAllMocks();
});

function account(id: string, providerId: ConnectorConnection["providerId"] = "gitlab"): ConnectorConnection {
  return {
    id, providerId, authMethod: "token", status: "connected", connectedAt: "2026-01-01",
    identity: { domain: "engineering", issuer: providerId, subject: id, generation: 1 },
    accountLabel: "Example", config: {}
  };
}

async function mount(first: ConnectorConnection, ...others: ConnectorConnection[]) {
  data.connectors = {
    providers: [{ id: first.providerId, displayName: first.providerId, tokenHint: "" }],
    connections: [first, ...others]
  };
  await act(async () => render(h(ConnectorsPanel, {}), host));
}

function picker() {
  const select = host.querySelector<HTMLSelectElement>("select[aria-label='Account']");
  expect(select).toBeTruthy();
  return select!;
}

async function choose(id: string) {
  const select = picker();
  await act(async () => {
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("requires a choice for duplicate names and never switches after revocation", async () => {
  await mount(account("101"), account("202"));
  expect(picker().value).toBe("");
  expect(picker().textContent).toContain("Example · 101");
  expect(picker().textContent).toContain("Example · 202");
  expect(host.querySelector(".catalog-health-line")?.textContent).toContain("1 provider · 2 accounts");
  expect(api).not.toHaveBeenCalled();
  await choose("202");
  expect(api).toHaveBeenCalledWith("/api/connectors/202/issues?coverage=1");
  await mount(account("101"));
  expect(picker().value).toBe("");
  expect(host.querySelector('[aria-label="Edit Sign-in method"]')).toBeNull();
  expect(api.mock.calls.some(([url]) => url.startsWith("/api/connectors/101/issues"))).toBe(false);
});

async function click(label: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) =>
    item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

it("saves selected projects with one PATCH and blocks projects bound to another account", async () => {
  const a = account("101", "github");
  a.config.projectIds = ["q"];
  await mount(a, account("202", "github"));
  await choose("202");
  await click("Edit Projects");
  const boxes = host.querySelectorAll<HTMLInputElement>("dialog[open] input[type=checkbox]");
  expect(boxes).toHaveLength(3);
  expect(boxes[1]?.disabled).toBe(true);
  await act(async () => boxes[0]!.click());
  await act(async () => boxes[2]!.click());
  await click("Save");
  expect(api).toHaveBeenCalledWith("/api/connectors/202", {
    method: "PATCH", body: JSON.stringify({ config: { projectIds: ["p", "r"] }, expectedProjectIds: null })
  });
});

it("distinguishes replacing, adding and confirming a disconnect", async () => {
  await mount(account("101"), account("202"));
  await choose("202");
  async function submit(action: string) {
    const field = host.querySelector<HTMLInputElement>("dialog[open] input[type=password]")!;
    await act(async () => {
      field.value = "fixture";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(action);
  }
  await click("Edit Sign-in method");
  await submit("Replace token");
  expect(api).toHaveBeenCalledWith("/api/connectors/gitlab/connect", {
    method: "POST", body: JSON.stringify({ method: "token", token: "fixture", connectionId: "202" })
  });
  await click("New account");
  await click("Edit Personal access token");
  await submit("Connect");
  expect(api).toHaveBeenCalledWith("/api/connectors/gitlab/connect", {
    method: "POST", body: JSON.stringify({ method: "token", token: "fixture", enroll: true })
  });
  await choose("202");
  await click("Edit Sign-in method");
  await click("Disconnect…");
  expect(host.querySelector(".edit-dialog-confirm-text")?.textContent).toContain("Example · 202");
  expect(host.querySelector(".edit-dialog-confirm-text")?.textContent).toContain("Existing links will stop syncing");
  expect(api).not.toHaveBeenCalledWith("/api/connectors/202", { method: "DELETE" });
  await click("Disconnect");
  expect(api).toHaveBeenCalledWith("/api/connectors/202", { method: "DELETE" });
  expect(host.querySelector("[role=status]")?.textContent).toBe("Account disconnected.");
});

it("keeps a late list refresh and the previous account's bindings out of the selected workspace", async () => {
  const a = account("101", "clickup");
  const b = account("202", "clickup");
  a.config.clickup = { teamId: "one", listProjectBindings: { old: "q" }, cachedResources: [{ id: "old", label: "Old" }] };
  b.config.clickup = { teamId: "two", cachedResources: [{ id: "new", label: "Current" }] };
  await mount(a, b);
  await choose("101");
  const delayed = Promise.withResolvers<unknown>();
  api.mockReturnValueOnce(delayed.promise);
  await click("Sync lists");
  expect(api).toHaveBeenCalledWith("/api/connectors/101/resources?refresh=1");
  await choose("202");
  await act(async () => delayed.resolve([{ id: "late", label: "Late" }]));
  expect(host.textContent).not.toContain("Late");
  await click("Edit Current");
  const check = host.querySelector<HTMLInputElement>("dialog[open] input[type=checkbox]")!;
  await act(async () => check.click());
  const project = host.querySelector<HTMLSelectElement>("#clickup-list-project")!;
  await act(async () => {
    project.value = "r";
    project.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Save");
  expect(api).toHaveBeenCalledWith("/api/connectors/202", {
    method: "PATCH", body: JSON.stringify({ config: { clickup: {
      ...b.config.clickup, listId: "new", subscribedListIds: ["new"], listProjectBindings: { new: "r" }
    } } })
  });
});

it("retains each refresh when two list requests resolve in reverse order", async () => {
  await mount(account("101", "clickup"), account("202", "clickup"));
  await choose("101");
  const delayed = Promise.withResolvers<unknown>();
  api.mockReturnValueOnce(delayed.promise);
  await click("Sync lists");
  await choose("202");
  api.mockResolvedValueOnce([{ id: "fresh", label: "Fresh" }]);
  await click("Sync lists");
  expect(host.textContent).toContain("Fresh");
  await act(async () => delayed.resolve([{ id: "other", label: "Other" }]));
  expect(host.textContent).toContain("Fresh");
  expect(host.textContent).not.toContain("Other");
  await choose("101");
  expect(host.textContent).toContain("Other");
  expect(host.textContent).not.toContain("Fresh");
});

it("opens a sole account and closes the projects dialog without rewriting unchanged grants", async () => {
  await mount(account("101"));
  expect(picker().value).toBe("101");
  await click("Edit Projects");
  await click("Save");
  expect(host.querySelector("dialog[open]")).toBeNull();
  expect(api.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
});

it("blocks stale project edits and reopens with the refreshed selection", async () => {
  const a = account("101");
  await mount(a);
  await click("Edit Projects");
  const boxes = () => host.querySelectorAll<HTMLInputElement>("dialog[open] input[type=checkbox]");
  await act(async () => boxes()[0]!.click());
  await mount({ ...a, config: { projectIds: ["q"] } });
  expect(host.textContent).toContain("Projects changed");
  expect(host.querySelector("dialog[open] button[type=submit]")).toBeNull();
  expect(api.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  await click("Close");
  await click("Edit Projects");
  expect(Array.from(boxes(), box => box.checked)).toEqual([false, true, false]);
  await act(async () => boxes()[1]!.click());
  await click("Save");
  expect(api).toHaveBeenCalledWith("/api/connectors/101", {
    method: "PATCH", body: JSON.stringify({ config: { projectIds: [] }, expectedProjectIds: ["q"] })
  });
});

it("excludes a failed first sign-in and offers enrollment", async () => {
  await mount({ ...account("101"), status: "error", accountLabel: "Invalid token" });
  expect(host.querySelector(".catalog-health-line")?.textContent).toContain("0 accounts");
  expect(host.querySelector("select[aria-label=Account]")).toBeNull();
  expect(host.textContent).not.toContain("Invalid token");
  await click("Edit Personal access token");
});

it("allows narrowing automatic access to no projects", async () => {
  const a = account("101");
  await mount({ ...a, defaultProjectAccess: true });
  expect(host.textContent).toContain("All projects");
  await click("Edit Projects");
  const boxes = host.querySelectorAll<HTMLInputElement>("dialog[open] input[type=checkbox]");
  expect(Array.from(boxes, box => box.checked)).toEqual([true, true, true]);
  for (const box of boxes) await act(async () => box.click());
  await click("Save");
  expect(api).toHaveBeenCalledWith("/api/connectors/101", {
    method: "PATCH", body: JSON.stringify({ config: { projectIds: [] }, expectedProjectIds: "automatic" })
  });
  await mount({ ...a, config: { projectIds: [] } });
  expect(host.textContent).toContain("None");
});

it("verifies the existing GitHub CLI connection without sending a replacement token", async () => {
  const prior = account("101", "github");
  delete prior.identity;
  prior.authMethod = "gh_cli";
  await mount(prior);
  await click("Edit Sign-in method");
  const input = host.querySelector<HTMLInputElement>("dialog[open] #github-subject")!;
  await act(async () => {
    input.value = "42";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Verify account");
  expect(api).toHaveBeenCalledWith("/api/connectors/github/connect", {
    method: "POST", body: JSON.stringify({ method: "gh", connectionId: "101", verifySubject: "42" })
  });
});

it("drops retired project grants while comparing against the full saved selection", async () => {
  const a = account("101", "github");
  a.config.projectIds = ["retired"];
  await mount(a, account("202", "github"));
  await choose("101");
  await click("Edit Projects");
  const box = host.querySelector<HTMLInputElement>("dialog[open] input[type=checkbox]")!;
  await act(async () => box.click());
  await click("Save");
  expect(api).toHaveBeenCalledWith("/api/connectors/101", {
    method: "PATCH", body: JSON.stringify({ config: { projectIds: ["p"] }, expectedProjectIds: ["retired"] })
  });
});
