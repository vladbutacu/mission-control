// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://127.0.0.1:8123/"}
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantSettings } from "../src/ui/features/settings/assistant.js";
import { SkillsPanel } from "../src/ui/features/skills/page.js";
import { PluginsPanel } from "../src/ui/features/settings/plugins.js";
import { ui } from "../src/ui/app/state.js";
import { queries } from "../src/ui/data/queries.js";

const root = document.createElement("main");
afterEach(() => {
  act(() => render(null, root));
  queries.clear();
  ui.viewerOrigin = null;
  vi.unstubAllGlobals();
});

it("renders Assistant sections together, reuses the provider and keeps personal sources out of the cache", async () => {
  let finish!: (value: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const provider = vi.fn().mockReturnValueOnce(delayed).mockResolvedValue(Response.json({ revision: "b", profiles: [] }));
  const accounts = vi.fn(async () => Response.json({ configured: true, accounts: [
    { providerId: "gmail", id: "private-account", email: "private@example.test", calendars: [] },
  ] }));
  vi.stubGlobal("fetch", (path: string) => path === "/api/assistant/mcp" ? Promise.resolve(Response.json([])) : path === "/api/connectors/google" ? accounts() : provider());
  act(() => render(h(AssistantSettings, {}), root));
  expect(root.textContent).toContain("Inference");
  expect(root.textContent).toContain("Sources");
  expect(root.textContent).not.toContain("Loading");
  expect(accounts).toHaveBeenCalledTimes(1);
  finish(Response.json({ revision: "a", profiles: [] }));
  await vi.waitFor(() => expect(root.textContent).toContain("Set up Assistant"));
  expect(root.textContent).toContain("private@example.test");
  expect(JSON.stringify(queries.getQueriesData({ queryKey: ["settings"] }))).not.toContain("private@example.test");
  act(() => render(null, root));
  act(() => render(h(AssistantSettings, {}), root));
  expect(root.textContent).toContain("Set up Assistant");
  expect(root.textContent).not.toContain("Loading");
});

it("keeps plugin status visible if a later read fails", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ mode: "managed", installedVersion: "1.0.0",
    sharedVersion: null, affectedWorkflows: [], fingerprint: "one" }))
    .mockResolvedValueOnce(Response.json({ error: "Offline" }, { status: 503 }));
  vi.stubGlobal("fetch", request);
  act(() => render(h(PluginsPanel, {}), root));
  await vi.waitFor(() => expect(root.textContent).toContain("1.0.0"));
  act(() => render(null, root));
  act(() => render(h(PluginsPanel, {}), root));
  expect(root.textContent).toContain("1.0.0");
  await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain("Offline"));
  expect(root.textContent).toContain("1.0.0");
});

it("refreshes the Skills list without unmounting its search field", async () => {
  const skill = { name: "test", category: "other", description: "First" };
  const updated = { ...skill, description: "Updated" };
  const list = vi.fn().mockResolvedValueOnce(Response.json({ skills: [skill], kernelSections: [] }))
    .mockResolvedValueOnce(Response.json({ skills: [updated], kernelSections: [] }));
  vi.stubGlobal("fetch", (path: string) => path === "/api/skills" ? list() : Promise.resolve(Response.json({ name: "test", content: "body" })));
  act(() => render(h(SkillsPanel, {}), root));
  expect(root.textContent).not.toContain("Loading skills");
  await vi.waitFor(() => expect(root.textContent).toContain("First"));
  const field = root.querySelector("#skillsFilter");
  expect(field).toBeTruthy();
  await queries.invalidateQueries({ queryKey: ["settings", "skills"] });
  await vi.waitFor(() => expect(root.textContent).toContain("Updated"));
  expect(root.querySelector("#skillsFilter")).toBe(field);
});

it("never displays a previous viewer's provider summary while the next viewer starts", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ revision: "a", profiles: [] }))
    .mockResolvedValueOnce(Response.json({ revision: "b", profiles: [], unavailable: "provider" }));
  vi.stubGlobal("fetch", (path: string) => path === "/api/assistant/mcp" ? Promise.resolve(Response.json([])) : path === "/api/connectors/google"
    ? Promise.resolve(Response.json({ configured: true, accounts: [] })) : request());
  ui.viewerOrigin = "http://[::1]:51111";
  act(() => render(h(AssistantSettings, {}), root));
  await vi.waitFor(() => expect(root.textContent).toContain("Set up Assistant"));
  act(() => render(null, root));
  ui.viewerOrigin = "http://[::1]:52222";
  act(() => render(h(AssistantSettings, {}), root));
  expect(root.textContent).not.toContain("Set up Assistant");
  await vi.waitFor(() => expect(root.textContent).toContain("Choose provider"));
});
