import { expect, it, vi } from "vitest";
import type { AutomationSource } from "../src/connectors/automation-sources.ts";
import { gitlabSignal } from "../src/connectors/gitlab-automation.ts";

const issue = { provider: "gitlab" as const, connectionId: "gl", project: "73", id: "1",
  url: "https://gitlab.com/group/one/-/issues/1" };
const source: AutomationSource = { connectionId: "gl", provider: "gitlab", account: "99", source: "73",
  authors: ["99"], since: Date.parse("2026-01-02T00:00:00Z"), revision: "r", paused: false };
const actor = { id: 99 };
const original = { project_id: 73, iid: 1, web_url: issue.url, state: "opened", labels: [], description: "",
  author: actor, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const note = { id: 4, body: "@mc plan", author: actor, system: false,
  created_at: "2026-01-03T00:00:00Z", updated_at: "2026-01-03T00:00:00Z" };

function fixture(current: object = original, pages: unknown[][] = [[]], bot = false) {
  return vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v4/projects/73/issues/1") return Response.json(current);
    if (url.pathname === "/api/v4/users/99") return Response.json({ id: 99, bot });
    if (url.pathname === "/api/v4/projects/73/issues/1/resource_label_events") return Response.json([]);
    if (url.pathname === "/api/v4/projects/73/issues/1/notes") {
      const page = Number(url.searchParams.get("page") ?? 1);
      return Response.json(pages[page - 1] ?? [], { headers: { "x-next-page": page < pages.length ? String(page + 1) : "" } });
    }
    throw Error("Unexpected request");
  });
}

it("uses exact labels or verified human descriptions and rejects wrong project identity", async () => {
  vi.stubGlobal("fetch", fixture({ ...original, labels: ["MC"] }));
  try { expect(await gitlabSignal(issue, source, "fixture")).toMatchObject({ kind: "MC label" }); }
  finally { vi.unstubAllGlobals(); }
  vi.stubGlobal("fetch", fixture({ ...original, description: "@mc plan" }));
  try { expect(await gitlabSignal(issue, source, "fixture")).toMatchObject({ kind: "@mc description", author: "99" }); }
  finally { vi.unstubAllGlobals(); }
  vi.stubGlobal("fetch", fixture({ ...original, project_id: 74, labels: ["MC"] }));
  try { await expect(gitlabSignal(issue, source, "fixture")).rejects.toThrow(/identity/i); }
  finally { vi.unstubAllGlobals(); }
});

it("checks paged notes by stable human ID and creation time, ignoring system, old, edited and untrusted notes", async () => {
  const fetcher = fixture(original, [[{ ...note, system: true }, { ...note, author: { id: 7, name: "Owner" } },
    { ...note, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-04T00:00:00Z" },
    { ...note, updated_at: "2026-01-04T00:00:00Z" }], [note]]);
  vi.stubGlobal("fetch", fetcher);
  try {
    expect(await gitlabSignal(issue, source, "fixture")).toMatchObject({ kind: "@mc comment", id: "4", author: "99" });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("page=2"))).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});

it("rejects bot echoes, missing edit provenance, and stale requests after retirement", async () => {
  for (const [current, pages, bot, retired] of [
    [{ ...original, description: "@mc plan" }, [[]], true, undefined],
    [{ ...original, description: "@mc plan", updated_at: "2026-01-04T00:00:00Z" }, [[]], false, undefined],
    [{ ...original, labels: ["MC"] }, [[{ ...note, created_at: "2026-01-03T00:00:00Z" }]], false, Date.parse("2026-01-04T00:00:00Z")]
  ] as const) {
    vi.stubGlobal("fetch", fixture(current, pages.map(p => [...p]), bot));
    try { expect(await gitlabSignal(issue, source, "fixture", retired)).toBeUndefined(); }
    finally { vi.unstubAllGlobals(); }
  }
});

it("rechecks blockers and shares a planning ticket with a concurrent manual start", async () => {
  const { mkdtemp, mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { rmRoot } = await import("./helpers/rm-root.ts");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const { onboardProject } = await import("../src/core/projects/registry.ts");
  const { listTasks } = await import("../src/core/tasks/tasks.ts");
  const { saveConnection } = await import("../src/connectors/store.ts");
  const { scanDiscovery } = await import("../src/connectors/discovery-coverage.ts");
  const { startDiscoveredIssue } = await import("../src/connectors/issue-discovery.ts");
  const { issueKey } = await import("../src/connectors/issue-links.ts");
  const { MemoryConnectorVault } = await import("../src/connectors/vault/memory.ts");
  const root = await mkdtemp(join(tmpdir(), "gitlab-auto-"));
  try {
    await ensureHarnessRepository(root);
    const repoPath = join(root, "repo");
    await mkdir(repoPath);
    execFileSync("git", ["init", "-q"], { cwd: repoPath });
    const project = await onboardProject(root, { repoPath, repositoryUrl: "https://gitlab.com/group/one" });
    const connection = await saveConnection(root, { id: "gl", providerId: "gitlab", status: "connected",
      authMethod: "token", identity: { domain: "engineering", issuer: "https://gitlab.com", subject: "99", generation: 1 },
      connectedAt: "test", config: {} });
    const vault = new MemoryConnectorVault();
    await vault.set("gl", { accessToken: "fixture" });
    await scanDiscovery(root, connection, "issues", undefined, () => issueKey(issue), async options => {
      options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
      return [{ title: "Test", description: "Source", source: "gitlab", upstream: issue }];
    });
    const { configureAutomation } = await import("../src/connectors/automation-sources.ts");
    const { processDiscoveredAutomation } = await import("../src/connectors/issue-automation.ts");
    let blocked = true;
    let requested = true;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/links")) return Response.json(blocked ? [{
        project_id: 74, iid: 1, state: "opened", link_type: "is_blocked_by",
        web_url: "https://gitlab.com/group/two/-/issues/1"
      }] : []);
      if (path.endsWith("/users/99")) return Response.json({ id: 99, bot: false });
      if (path.endsWith("/projects/73")) return Response.json({ id: 73 }, { headers: { date: "Thu, 01 Jan 2026 00:00:00 GMT" } });
      if (path.endsWith("/notes")) return Response.json(requested ? [note] : [], { headers: { "x-next-page": "" } });
      if (path.endsWith("/issues/1")) return Response.json(original);
      throw Error("Unexpected request");
    });
    await configureAutomation(root, "gl", { source: "73", enabled: true, authors: [] }, { vault });
    const process = () => processDiscoveredAutomation(root, connection,
      [{ title: "Test", description: "Source", source: "gitlab", upstream: issue }], { vault });
    await process();
    expect(await listTasks(root)).toHaveLength(0);
    blocked = false;
    requested = false;
    await process();
    expect(await listTasks(root)).toHaveLength(0);
    requested = true;
    await Promise.all([process(), startDiscoveredIssue(root, "gl", issueKey(issue), { vault })]);
    expect(await listTasks(root)).toMatchObject([{ projectId: project.id, upstream: issue,
      workflowRun: { currentStepId: "plan" } }]);
  } finally { vi.unstubAllGlobals(); await rmRoot(root); }
});

it("accepts a new label event after retirement and rejects unverifiable edits", async () => {
  const retired = Date.parse("2026-01-03T00:00:00Z");
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/resource_label_events")) return Response.json([
      { id: 8, action: "add", label: { name: "MC" }, created_at: "2026-01-04T00:00:00Z" }
    ], { headers: { "x-next-page": "" } });
    return Response.json({ ...original, labels: ["MC"] });
  });
  try {
    expect(await gitlabSignal(issue, source, "fixture", retired)).toMatchObject({ kind: "MC label", id: "8" });
  } finally { vi.unstubAllGlobals(); }
  vi.stubGlobal("fetch", fixture({ ...original, description: "@mc plan",
    updated_at: "2026-01-04T00:00:00Z", last_edited_at: "2026-01-04T00:00:00Z",
    last_edited_by: { id: 7 }, updated_by: actor }));
  try { expect(await gitlabSignal(issue, source, "fixture")).toBeUndefined(); }
  finally { vi.unstubAllGlobals(); }
});

it("fails closed on a denied notes page and a different account", async () => {
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/issues/1")) return Response.json(original);
    if (url.searchParams.get("page") === "2") return new Response("", { status: 403 });
    return Response.json([{ ...note, system: true }], { headers: { "x-next-page": "2" } });
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    await expect(gitlabSignal({ ...issue, connectionId: "other" }, source, "fixture")).rejects.toThrow(/identity/i);
    await expect(gitlabSignal(issue, source, "fixture")).rejects.toThrow(/verification/i);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { vi.unstubAllGlobals(); }
});

it("rejects edited text from an unverified editor, including an allowlisted bot", async () => {
  const edited = { ...original, description: "@mc plan", last_edited_at: "2026-01-04T00:00:00Z",
    last_edited_by: { id: 7 } };
  vi.stubGlobal("fetch", fixture(edited));
  try {
    expect(await gitlabSignal(issue, { ...source, authors: ["99", "7"] }, "fixture")).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/issues/1")) return Response.json({ ...edited, last_edited_by: actor });
    if (path.endsWith("/users/99")) return Response.json({ id: 99, bot: true });
    return Response.json([], { headers: { "x-next-page": "" } });
  });
  try { expect(await gitlabSignal(issue, source, "fixture")).toBeUndefined(); }
  finally { vi.unstubAllGlobals(); }
});

it("resumes a long notes scan and rechecks the candidate page", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "gitlab-pages-"));
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  await ensureHarnessRepository(root);
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/issues/1")) return Response.json(original);
    if (url.pathname.endsWith("/users/99")) return Response.json({ id: 99, bot: false });
    const page = Number(url.searchParams.get("page"));
    return Response.json(page === 22 ? [note] : [{ ...note, system: true }],
      { headers: { "x-next-page": page < 22 ? String(page + 1) : "" } });
  });
  try {
    await expect(gitlabSignal(issue, source, "fixture", undefined, root)).rejects.toThrow(/incomplete/i);
    expect(await gitlabSignal(issue, source, "fixture", undefined, root)).toMatchObject({ kind: "@mc comment", id: "4" });
    expect(await gitlabSignal(issue, source, "fixture", undefined, root)).toMatchObject({ kind: "@mc comment", id: "4" });
  } finally { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); }
});
