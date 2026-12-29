import request from "supertest";
import { createServer } from "../src/server/app.ts";
import type { UpstreamIssue } from "../src/core/types.ts";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, updateProject } from "../src/core/projects/registry.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { discoverIssues } from "../src/connectors/issue-discovery.ts";
import { projectBacklogSnapshot } from "../src/connectors/project-backlog.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { scanDiscovery } from "../src/connectors/discovery-coverage.ts";
import * as repoBind from "../src/connectors/repo-bind.ts";
import * as registry from "../src/core/projects/registry.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-backlog-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

async function project(name: string) {
  const repoPath = join(root, name);
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  return onboardProject(root, { repoPath, name });
}

async function stateFiles() {
  const files: Record<string, string> = {};
  async function visit(relative: string) {
    for (const entry of await readdir(join(root, "data/state", relative), { withFileTypes: true })) {
      const name = join(relative, entry.name);
      if (entry.isDirectory()) await visit(name);
      else if (entry.isFile()) files[name] = await readFile(join(root, "data/state", name), "utf8");
    }
  }
  await visit("");
  return files;
}

it("syncs shared ClickUp tasks without creating work or sending provider writes", async () => {
  const p = await project("one");
  const q = await project("two");
  await saveConnection(root, { id: "cu", providerId: "clickup", status: "connected", authMethod: "token",
    accountLabel: "Fixture", connectedAt: "fixture", config: {
      clickup: { subscribedListIds: ["a", "b"], listProjectBindings: { a: p.id, b: q.id } }
    } });
  const vault = new MemoryConnectorVault();
  await vault.set("cu", { accessToken: "fixture" });
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push(init?.method ?? "GET");
    const url = new URL(String(input));
    if (!url.pathname.includes("/list/")) throw Error("Unexpected provider request");
    return Response.json({ tasks: [{ id: "42", name: "Shared", url: "https://app.clickup.com/t/42" }] });
  });
  const taskFile = join(root, "data/state/tasks.json");
  const before = await readFile(taskFile, "utf8").catch(() => null);
  await discoverIssues(root, "cu", { vault });
  const beforeRead = await stateFiles();
  const { rows } = await projectBacklogSnapshot(root);
  expect(await stateFiles()).toEqual(beforeRead);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.projectId).toBeUndefined();
  expect(await readFile(taskFile, "utf8").catch(() => null)).toBe(before);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(method => method === "GET")).toBe(true);
});

it("rejects a project repoint during a backlog read", async () => {
  const p = await project("one");
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const readProjects = registry.readStoredProjects;
  vi.spyOn(registry, "readStoredProjects").mockImplementationOnce(async root => {
    const initial = await readProjects(root);
    entered();
    await blocked;
    return initial;
  });
  const result = projectBacklogSnapshot(root);
  await waiting;
  const newPath = join(root, "replacement");
  await mkdir(newPath);
  execFileSync("git", ["init", "-q"], { cwd: newPath });
  await updateProject(root, p.id, { repoPath: newPath });
  release();
  await expect(result).rejects.toThrow("Projects changed");
});

it("bounds and reuses origin lookups and returns cached coverage", async () => {
  for (let index = 0; index < 5; index++) await project(`repo-${index}`);
  const connection = await saveConnection(root, { id: "gl", providerId: "gitlab", status: "connected",
    authMethod: "token", accountLabel: "Fixture", connectedAt: "fixture", config: {} });
  await scanDiscovery<{ title: string; upstream: UpstreamIssue }>(root, connection, "issues", undefined, item => item.upstream.id, async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return [{ title: "Issue", upstream: { provider: "gitlab" as const, connectionId: "gl", project: "123",
      id: "42", url: "https://gitlab.com/group/repo/-/issues/42" } }];
  });
  let active = 0;
  let peak = 0;
  const origins = vi.spyOn(repoBind, "readOriginRemote").mockImplementation(async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    return null;
  });
  const first = await projectBacklogSnapshot(root);
  expect(first.connections).toMatchObject([{ id: "gl", source: "gitlab", coverage: { complete: true } }]);
  expect(origins).toHaveBeenCalledTimes(5);
  expect(peak).toBeLessThanOrEqual(4);
  await Promise.all([projectBacklogSnapshot(root), projectBacklogSnapshot(root)]);
  expect(origins).toHaveBeenCalledTimes(5);
});

it("marks sidebar counts incomplete and scopes filtered totals to the chosen provider", async () => {
  for (const providerId of ["github", "gitlab"] as const) {
    const connection = await saveConnection(root, { id: providerId, providerId, status: "connected",
      authMethod: "token", accountLabel: "Fixture", connectedAt: "fixture", config: {} });
    await scanDiscovery<{ title: string; upstream: UpstreamIssue }>(root, connection, "issues", undefined,
      item => item.upstream.id, async options => {
        const complete = providerId === "gitlab";
        options.onCoverage?.({ complete, startPage: 1, pages: 1, count: 1, nextPage: complete ? null : 2,
          reason: complete ? "complete" : "timeout" });
        return [{ title: "Issue", upstream: { provider: providerId, connectionId: providerId, id: "42",
          url: complete ? "https://gitlab.com/group/repo/-/issues/42" : "https://github.com/group/repo/issues/42" } }];
      });
  }
  const client = request(createServer({ root, testMode: true }));
  const counts = await client.get("/api/projects/backlog/counts").expect(200);
  expect(counts.body).toMatchObject({ partial: true, unassigned: 2 });
  expect(counts.body.destinations).toEqual(expect.arrayContaining([
    { id: "github", checkedAt: expect.any(String), partial: true, projects: [] },
    { id: "gitlab", checkedAt: expect.any(String), partial: false, projects: [] }
  ]));
  const result = await client.get("/api/projects/~unassigned/backlog?source=gitlab").expect(200);
  expect(result.body).toMatchObject({ total: 1, count: 1 });
});

it("rejects sync and pickup from a replaced account before reading the provider", async () => {
  await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", accountLabel: "Example", connectedAt: "first", config: {} });
  const api = request(createServer({ root, testMode: true }));
  const { body } = await api.get("/api/projects/~unassigned/backlog").expect(200);
  const scope = body.connections[0].scope;
  expect(scope).toEqual(expect.any(String));
  await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", accountLabel: "Replacement", connectedAt: "second", config: {} });
  const sync = await api.post("/api/connectors/gh/import?coverage=1&scope=" + scope);
  expect(sync.body.error).toMatch(/account changed/i);
  const start = await api.post("/api/connectors/gh/issues/start").send({ key: "missing", scope });
  expect(start.body.error).toMatch(/account changed/i);
});
