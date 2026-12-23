// @vitest-environment happy-dom
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ui } from "../src/ui/app/state.ts";
import type { AppState } from "../src/ui/app/types.ts";
import { createDemoBackend } from "../src/ui/demo/backend/backend.ts";
import { installDemoBackend } from "../src/ui/demo/install.ts";
import { attentionSections, runningTasks } from "../src/ui/features/home/selectors.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");

/**
 * Text that would mean data from a real machine: generic home folders, token prefixes, and
 * this machine's own user name and home folder. The last two are read at run time, so no
 * name or path is written in the repository.
 * shortcut: a user name under 4 characters is skipped, because it would match ordinary words.
 */
function localDataPattern(): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const { username } = os.userInfo();
  const own = [escape(os.homedir()), ...(username.length >= 4 ? [`\\b${escape(username)}\\b`] : [])];
  return new RegExp(["/Users/", "/home/[a-z]", "ghp_", "github_pat_", "sk-[A-Za-z0-9]{12}", ...own].join("|"), "i");
}

function get(backend: ReturnType<typeof createDemoBackend>, path: string) {
  return backend.handle({ method: "GET", path, query: new URLSearchParams(), body: null });
}
function post(backend: ReturnType<typeof createDemoBackend>, path: string, body: unknown = {}) {
  return backend.handle({ method: "POST", path, query: new URLSearchParams(), body });
}
function load(backend: ReturnType<typeof createDemoBackend>): AppState {
  const state = get(backend, "/api/state").json as AppState;
  ui.data = state;
  return state;
}

describe("demo backend", () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it("filters Metrics by harness using only the demo runs", () => {
    const backend = createDemoBackend();
    const query = new URLSearchParams({ from: "2026-11-05", to: "2026-12-05", tz: "UTC", harness: "codex" });
    const result = backend.handle({ method: "GET", path: "/api/metrics", query, body: null });
    const count = backend.snapshot().runs.filter(run => run.agent === "codex").length;
    expect(count).toBeGreaterThan(0);
    expect(result.json).toMatchObject({ total: { runs: count } });
  });

  it("puts a ticket in every Home group", () => {
    const state = load(createDemoBackend());
    const groups = attentionSections(state.tasks).map((s) => s.id);
    expect(groups).toEqual(["blocked", "plan_review", "artifact_review", "forge_review", "awaiting", "merge", "stalled", "resumable"]);
    expect(runningTasks(state.tasks).map((t) => t.id)).toEqual(["b6190e2c", "d49a7e03"]);
    expect(state.projects).toHaveLength(3);
  });

  it("shows a disconnected plugin in the browser demo and keeps installation local to the real app", () => {
    const backend = createDemoBackend();
    expect(get(backend, "/api/plugins/agentkit").json).toMatchObject({ mode: "disconnected", installedVersion: null });
    expect(post(backend, "/api/plugins/agentkit/apply", { action: "install" }).status).toBe(400);
  });

  it("keeps edits in memory and drops them on reset", () => {
    const backend = createDemoBackend();
    expect(post(backend, "/api/tasks/7f3a91c2/approve-plan", { version: 1 }).status).toBe(200);
    let state = load(backend);
    expect(attentionSections(state.tasks).some((s) => s.id === "plan_review")).toBe(false);
    expect(state.inflightTaskIds).toContain("7f3a91c2");
    vi.advanceTimersByTime(5000);
    state = load(backend);
    expect(state.inflightTaskIds).not.toContain("7f3a91c2");
    backend.reset();
    state = load(backend);
    expect(attentionSections(state.tasks).some((s) => s.id === "plan_review")).toBe(true);
  });

  it("opens the demo connector without issue discovery or PR plan errors", () => {
    const backend = createDemoBackend();
    expect(get(backend, "/api/connectors/conn-github/issues")).toEqual({ status: 200, json: [] });
    expect(get(backend, "/api/connectors/legacy-pr-plans")).toEqual({ status: 200, json: [] });
  });

  it("announces changes to the app", () => {
    const backend = createDemoBackend();
    const seen: string[][] = [];
    backend.subscribe((scopes) => seen.push(scopes));
    post(backend, "/api/tasks/48a5d3e7/resume");
    expect(seen.length).toBeGreaterThan(0);
  });

  it("refuses actions it cannot fake instead of pretending", () => {
    const backend = createDemoBackend();
    expect(post(backend, "/api/projects/pick-folder").status).toBe(400);
    expect(get(backend, "/api/nope").status).toBe(404);
    expect(post(backend, "/api/tasks/missing/cancel").status).toBe(400);
  });

  it("carries nothing from a real machine", () => {
    const backend = createDemoBackend();
    const everything = JSON.stringify([get(backend, "/api/state").json, get(backend, "/api/skills").json, get(backend, "/api/version").json]);
    expect(everything).not.toMatch(localDataPattern());
  });

  it("the check itself catches this machine's home folder", () => {
    expect(`path ${os.homedir()}/repo`).toMatch(localDataPattern());
    expect("a made-up path /work/northwind-api").not.toMatch(localDataPattern());
  });
});

describe("demo fetch shim", () => {
  it("answers /api from memory and leaves other URLs to the real fetch", async () => {
    const realFetch = vi.fn(async () => new Response("real"));
    const fake = { fetch: realFetch, location: { href: "https://example.test/demo/", origin: "https://example.test" } } as unknown as typeof globalThis;
    installDemoBackend(createDemoBackend(), fake);

    const shell = await fake.fetch("/api/state/shell");
    expect(shell.headers.get("X-Sam-Viewer-Origin")).toBe(fake.location.origin);
    const state = (await (await fake.fetch("/api/state")).json()) as AppState;
    expect(state.tasks.length).toBeGreaterThanOrEqual(9);
    expect(realFetch).not.toHaveBeenCalled();

    await fake.fetch("https://example.test/theme.css");
    expect(realFetch).toHaveBeenCalledTimes(1);
  });
});

it("provides the same lightweight preferences as the dashboard", () => {
  const backend = createDemoBackend();
  const state = load(backend);
  expect(get(backend, "/api/state/preferences").json).toEqual({ root: state.root, settings: state.settings });
});

it("previews the preset Sam provider without connecting to external services", () => {
  const backend = createDemoBackend();
  const path = "/api/assistant/settings";
  const request = (op: string, body: unknown) =>
    backend.handle({ method: "POST", path: path + "/" + op, query: new URLSearchParams(), body });
  expect(get(backend, "/api/connectors/google").json).toMatchObject({ accounts: [] });
  const settings = get(backend, path).json as { configured: unknown };
  expect(request("test", settings.configured).json).toEqual({ ok: true });
  const preview = request("preview", settings.configured).json as { review: string };
  expect(request("apply", { review: preview.review }).json).toEqual(settings);
  expect(request("test", { source: "endpoint" }).status).toBe(400);
});
