// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://127.0.0.1:8123/"}
/* global document, HTMLInputElement, HTMLSelectElement */
import { h, render } from "preact";
import { queries } from "../src/ui/data/queries.js";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantSettings } from "../src/ui/features/settings/assistant.js";

const root = document.createElement("main");
const profile = { piProvider: "local", model: "fixture", baseUrl: "https://local.invalid", api: "openai-responses" };
const current = { ...profile, timeZone: "UTC", source: "pi", credential: true };
const get = { profiles: [profile], revision: "a" };

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  queries.clear();
  vi.unstubAllGlobals();
});

async function show(data: object, accounts: object[] = []) {
  document.body.append(root);
  const request = vi.fn().mockResolvedValueOnce(Response.json(data));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url === "/api/assistant/mcp" ? Promise.resolve(Response.json([])) : url === "/api/connectors/google"
    ? Promise.resolve(Response.json({ configured: true, accounts }))
    : request(url, init));
  await act(async () => render(h(AssistantSettings, {}), root));
  await vi.waitFor(() => expect(root.querySelector(".provider-setup button, [aria-label='Edit Provider']")).toBeTruthy());
  return request;
}
async function click(label: string) {
  await act(async () => {
    const button = Array.from(root.querySelectorAll("button")).find(b => (b.getAttribute("aria-label") ?? b.textContent) === label);
    expect(button, label).toBeTruthy();
    button!.click();
  });
}
function field(name: string) {
  return root.querySelector<HTMLInputElement | HTMLSelectElement>("#assistant-" + name)!;
}
async function type(name: string, value: string) {
  await act(async () => {
    const input = field(name);
    input.value = value;
    input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

it("sets up a discovered Pi profile through a destination preview without probing", async () => {
  const request = await show(get);
  await click("Set up Assistant");
  expect(field("source").value).toBe("pi");
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(Response.json({ review: "one", next: current, changed: true }));
  await click("Preview");
  await vi.waitFor(() => expect(root.textContent).toContain("Share"));
  expect(root.querySelector("dialog")?.textContent).toContain(profile.baseUrl);
  expect(request.mock.calls[1]![0]).toBe("/api/assistant/settings/preview");
  expect(JSON.parse(request.mock.calls[1]![1].body)).toMatchObject({ ...profile, source: "pi", revision: "a" });
  request.mockResolvedValueOnce(Response.json({ ...get, current, revision: "b" }));
  await click("Save");
  await vi.waitFor(() => expect(root.querySelector("[aria-label='Edit Provider']")).toBeTruthy());
  expect(request.mock.calls[2]![0]).toBe("/api/assistant/settings/apply");
  expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ review: "one" });
});

it("offers recovery without claiming an unavailable saved provider is active", async () => {
  const request = await show({ ...get, unavailable: "provider" });
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Saved provider unavailable");
  await click("Choose provider");
  expect(field("source").value).toBe("pi");
  expect(request).toHaveBeenCalledTimes(1);
});

it("clears credentials on destination changes and retains the draft on test and apply failure", async () => {
  const request = await show({ ...get, current });
  await click("Edit Provider");
  await type("source", "endpoint");
  await type("url", "https://one.invalid");
  await type("model", "fixture");
  await type("key", "synthetic");
  await type("url", "https://two.invalid");
  expect(field("key").value).toBe("");
  request.mockResolvedValueOnce(Response.json({ error: "No connection" }, { status: 400 }));
  await click("Test connection");
  await vi.waitFor(() => expect(root.textContent).toContain("No connection"));
  expect(request.mock.calls[1]![0]).toBe("/api/assistant/settings/test");
  expect(JSON.parse(request.mock.calls[1]![1].body)).not.toHaveProperty("apiKey");
  expect(field("url").value).toBe("https://two.invalid");
  request.mockResolvedValueOnce(Response.json({ review: "one", next: current, changed: true }));
  await click("Preview");
  await vi.waitFor(() => expect(root.textContent).toContain("Share"));
  request.mockResolvedValueOnce(Response.json({ error: "Preview expired" }, { status: 409 }));
  await click("Save");
  await vi.waitFor(() => expect(root.textContent).toContain("Preview expired"));
  expect(field("url").value).toBe("https://two.invalid");
});

it("restores the exact startup configuration even when the original provider came from Pi", async () => {
  const request = await show({ ...get, configured: current, current: {
    source: "endpoint", name: "Other", baseUrl: "https://two.invalid", api: profile.api,
    model: "fixture", timeZone: "UTC", credential: false,
  } });
  await click("Edit Provider");
  await type("key", "synthetic");
  await type("source", "configured");
  expect(field("key")).toBeNull();
  request.mockResolvedValueOnce(Response.json({ review: "one", next: current, changed: true }));
  await click("Preview");
  const input = JSON.parse(request.mock.calls[1]![1].body);
  expect(input.source).toBe("configured");
  expect(input).not.toHaveProperty("apiKey");
  expect(input).not.toHaveProperty("credential");
});

it("offers setup for available sources and links each connection to its own sharing controls", async () => {
  const account = { providerId: "gmail", email: "work@example.invalid", calendars: [] };
  await show({ ...get, current }, [
    { ...account, id: "mail&1", shared: true, monitoring: { state: "delayed" } },
    { ...account, id: "mail-2", shared: false },
  ]);
  const gmail = "#/settings?section=connectors&provider=gmail";
  const link = (href: string) => root.querySelector(`a[href="${href}"]`)?.textContent;
  await vi.waitFor(() => expect(link(gmail + "&account=mail%261")).toContain("Shared"));
  expect(link(gmail + "&account=mail%261")).toContain("Delayed");
  expect(link(gmail + "&account=mail-2")).toContain("Not shared");
  await click("Add source");
  expect(link(gmail)).toContain("Manage accounts");
  expect(link("#/settings?section=connectors&provider=google-calendar")).toContain("Set up");
});

it("shows calendar names only for shared accounts with a valid connection", async () => {
  const account = { providerId: "google-calendar", email: "me@example.invalid", shared: true };
  await show({ ...get, current }, [
    { ...account, id: "a", calendars: [{ label: "Team events" }] },
    { ...account, id: "b", reconnect: true, calendars: [{ label: "Unavailable events" }] },
    { ...account, id: "c", shared: false, calendars: [{ label: "Private events" }] },
  ]);
  await vi.waitFor(() => expect(root.textContent).toContain("Team events"));
  expect(root.textContent).toContain("Reconnect");
  expect(root.textContent).not.toMatch(/Unavailable events|Private events/);
});
