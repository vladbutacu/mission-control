import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, updateProject } from "../src/core/projects/registry.ts";
import { createServer } from "../src/server/app.ts";
import { scanDiscovery } from "../src/connectors/discovery-coverage.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { rmRoot } from "./helpers/rm-root.ts";
import type { UpstreamIssue } from "../src/core/types.ts";

import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { startDiscoveredIssue } from "../src/connectors/issue-discovery.ts";
import { readStoredTasks } from "../src/core/tasks/store.ts";
import { identityFor } from "../src/connectors/enrollment.ts";
import { configureAutomation } from "../src/connectors/automation-sources.ts";
import * as connections from "../src/connectors/connections.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "issue-override-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await rmRoot(root); });

async function project(name: string, url?: string) {
  const repoPath = join(root, name);
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  return onboardProject(root, { repoPath, name, ...(url ? { repositoryUrl: url } : {}) });
}

async function setup() {
  const original = await project("original", "https://github.com/acme/demo");
  const alternate = await project("alternate");
  const connection = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", connectedAt: "test", config: {} });
  await scanDiscovery(root, connection, "issues", undefined, (row: { upstream: UpstreamIssue }) => row.upstream.id, async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 2, nextPage: null, reason: "complete" });
    return ["1", "2"].map(id => ({ title: "Issue " + id, source: "github" as const, upstream: {
      provider: "github" as const, connectionId: "gh", project: "acme/demo", id,
      url: "https://github.com/acme/demo/issues/" + id
    } }));
  });
  const api = request(createServer({ root, testMode: true }));
  const counts = async () => (await api.get("/api/projects/backlog/counts").expect(200)).body;
  const backlog = async (id: string) => (await api.get("/api/projects/" + id + "/backlog").expect(200)).body;
  const assign = (body: object) => api.post("/api/projects/backlog/issue-assignment").send(body);
  return { original, alternate, counts, backlog, assign };
}

it("moves only the selected issue and restores its default", async () => {
  const { original, alternate, counts, backlog, assign } = await setup();
  const row = (await backlog(original.id)).items.find((item: { number: string }) => item.number === "1");
  const choice = { connectionId: "gh", key: row.startKey, projectId: alternate.id };
  const { body: preview } = await assign({ ...choice, action: "preview" }).expect(200);
  expect(preview).toMatchObject({ name: "alternate", repoPath: alternate.repoPath });
  await assign({ ...choice, action: "confirm", revision: preview.revision }).expect(200);
  expect((await counts()).projects).toMatchObject({ [original.id]: 1, [alternate.id]: 1 });
  expect((await backlog(alternate.id)).items[0]).toMatchObject({ number: "1", overrideProjectId: alternate.id });
  const clear = { ...choice, projectId: null };
  const { body: defaultPreview } = await assign({ ...clear, action: "preview" }).expect(200);
  await assign({ ...clear, action: "confirm", revision: defaultPreview.revision }).expect(200);
  expect((await counts()).projects).toMatchObject({ [original.id]: 2 });
});

it("holds an override when its destination is paused", async () => {
  const { original, alternate, counts, backlog, assign } = await setup();
  const row = (await backlog(original.id)).items[0];
  const choice = { connectionId: "gh", key: row.startKey, projectId: alternate.id };
  const { body } = await assign({ ...choice, action: "preview" }).expect(200);
  await assign({ ...choice, action: "confirm", revision: body.revision }).expect(200);
  await updateProject(root, alternate.id, { status: "paused" });
  expect((await counts()).unassigned).toBe(1);
  expect((await counts()).projects).toMatchObject({ [original.id]: 1 });
});

it("rejects a stale start after reassignment and preserves a started ticket", async () => {
  const { original, alternate, backlog, assign } = await setup();
  const row = (await backlog(original.id)).items[0];
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  let entered!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  let delay = true;
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/dependencies/blocked_by")) {
      if (delay) { entered(); await blocked; }
      return Response.json([]);
    }
    if (url.includes("/dependencies/blocking")) return Response.json([]);
    return Response.json({ number: 1, state: "open" });
  });
  const starting = startDiscoveredIssue(root, "gh", row.startKey, { vault, expectedProjectId: original.id });
  await waiting;
  const choice = { connectionId: "gh", key: row.startKey, projectId: alternate.id };
  const { body } = await assign({ ...choice, action: "preview" }).expect(200);
  await assign({ ...choice, action: "confirm", revision: body.revision }).expect(200);
  delay = false;
  resume();
  await expect(starting).rejects.toThrow(/project changed|assignment changed/i);
  const task = await startDiscoveredIssue(root, "gh", row.startKey, { vault, expectedProjectId: alternate.id });
  expect(task.projectId).toBe(alternate.id);
  await assign({ ...choice, projectId: null, action: "clear" }).expect(400);
  expect(await readStoredTasks(root)).toHaveLength(1);
});

it.each(["gitlab", "clickup"] as const)("keeps %s overrides scoped to the account and source", async provider => {
  const original = await project("original", provider === "gitlab" ? "https://gitlab.com/acme/demo" : undefined);
  const alternate = await project("alternate");
  const connection = await saveConnection(root, { id: "first", providerId: provider, status: "connected",
    authMethod: "token", connectedAt: "test", config: provider === "clickup"
      ? { clickup: { subscribedListIds: ["55", "66"], listProjectBindings: { "55": original.id, "66": original.id } } }
      : {} });
  const second = await saveConnection(root, { ...connection, id: "second" });
  async function scan(account: typeof connection, listId: string) {
    await scanDiscovery(root, account, "issues", undefined, (row: { upstream: UpstreamIssue }) => row.upstream.id, async options => {
      options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
      return [{ title: "Issue", source: provider, upstream: {
        provider, connectionId: account.id, id: "1",
        ...(provider === "clickup" ? { listId, url: "https://app.clickup.com/t/1" }
          : { project: "123", url: "https://gitlab.com/acme/demo/-/issues/1" })
      } }];
    });
  }
  await scan(connection, "55");
  await scan(second, "55");
  const api = request(createServer({ root, testMode: true }));
  const counts = async () => (await api.get("/api/projects/backlog/counts").expect(200)).body;
  const backlog = async (id: string) => (await api.get("/api/projects/" + id + "/backlog").expect(200)).body.items;
  const assign = (body: object) => api.post("/api/projects/backlog/issue-assignment").send(body);
  const rows = [...await backlog(original.id), ...await backlog("~unassigned")];
  const row = rows.find(item => item.connectionId === "first");
  const choice = { connectionId: "first", key: row.startKey, projectId: alternate.id };
  const { body: preview } = await assign({ ...choice, action: "preview" }).expect(200);
  await assign({ ...choice, action: "confirm", revision: preview.revision }).expect(200);
  await updateProject(root, alternate.id, { name: "Renamed" });
  expect((await backlog(alternate.id))[0]).toMatchObject({ connectionId: "first", projectName: "Renamed" });
  expect((await counts()).projects[alternate.id]).toBe(1);
  const clear = { ...choice, projectId: null };
  const { body: oldClear } = await assign({ ...clear, action: "preview" }).expect(200);
  if (provider === "clickup") {
    await scan(connection, "66");
    expect((await counts()).unassigned).toBeGreaterThan(0);
    await assign({ ...clear, action: "confirm", revision: oldClear.revision }).expect(400);
  }
  const { body: currentClear } = await assign({ ...clear, action: "preview" }).expect(200);
  await assign({ ...clear, action: "confirm", revision: currentClear.revision }).expect(200);
  expect((await counts()).projects[alternate.id]).toBeUndefined();
  await scan(connection, "55");
  expect((await counts()).projects[alternate.id]).toBeUndefined();
  await saveConnection(root, { ...connection, status: "disconnected" });
  expect((await counts()).projects[alternate.id]).toBeUndefined();
});

it("keeps the linked ticket when automatic pickup wins a concurrent assignment", async () => {
  const { original, alternate, backlog, assign } = await setup();
  const row = (await backlog(original.id)).items[0];
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/dependencies/")) return Response.json([]);
    return Response.json({ number: 1, state: "open" });
  });
  const choice = { connectionId: "gh", key: row.startKey, projectId: alternate.id };
  const { body: preview } = await assign({ ...choice, action: "preview" }).expect(200);
  let entered!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const starting = startDiscoveredIssue(root, "gh", row.startKey, { vault, automatic: async () => {
    entered();
    await blocked;
  } });
  await Promise.race([waiting, starting.then(() => { throw Error("Pickup ended before checking eligibility."); })]);
  const assigning = assign({ ...choice, action: "confirm", revision: preview.revision }).then(response => response);
  resume();
  expect((await starting).projectId).toBe(original.id);
  expect((await assigning).status).toBe(400);
  expect(await readStoredTasks(root)).toHaveLength(1);
});

it("checks current enrollment and trusted requests before confirming an assignment", async () => {
  const { original, alternate, backlog, assign } = await setup();
  const row = (await backlog(original.id)).items[0];
  const connection = (await import("../src/connectors/store.ts"));
  const current = await connection.getConnection(root, "gh");
  const verified = await saveConnection(root, { ...current!, identity: identityFor("github", 99, 1) });
  await scanDiscovery(root, verified, "issues", undefined, (item: { upstream: UpstreamIssue }) => item.upstream.id, async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return [{ title: "Issue 1", source: "github" as const, upstream: {
      provider: "github" as const, connectionId: "gh", project: "acme/demo", id: "1",
      url: "https://github.com/acme/demo/issues/1"
    } }];
  });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  vi.spyOn(connections, "getConnectorAccessToken").mockResolvedValue("fixture");
  const state = { author: 77, body: "@mc plan" };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/acme/demo") return Response.json({ full_name: "acme/demo" },
      { headers: { Date: "Tue, 01 Jan 2030 00:00:00 GMT" } });
    return Response.json({ data: { repository: { issue: { number: 1, state: "OPEN", body: state.body,
      author: { __typename: "User", databaseId: state.author }, lastEditedAt: null,
      labels: { nodes: [] }, comments: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
  });
  const choice = { connectionId: "gh", key: row.startKey, projectId: alternate.id };
  await writeJsonFile(root, "data/state/automation-reasons.json", { [row.startKey]: "@mc description · Planning requested" });
  const preview = async () => (await assign({ ...choice, action: "preview" }).expect(200)).body;
  expect((await preview()).signal).toBeUndefined();
  await configureAutomation(root, "gh", { source: "acme/demo", enabled: true, authors: [] }, { vault });
  expect((await preview()).signal).toBeUndefined();
  await configureAutomation(root, "gh", { source: "acme/demo", enabled: true, authors: ["77"] }, { vault });
  const trusted = await preview();
  expect(trusted.signal).toMatch(/@mc description/);
  await configureAutomation(root, "gh", { source: "acme/demo", enabled: true, authors: [] }, { vault });
  await assign({ ...choice, action: "confirm", revision: trusted.revision }).expect(400);
  expect((await preview()).signal).toBeUndefined();
});
