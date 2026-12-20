import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runClickUpTicketSync } from "../src/autonomy/handlers/clickup-ticket-sync.ts";
import { listAutonomyJobs } from "../src/autonomy/jobs.ts";
import { reconcileLinkedIssues } from "../src/connectors/issue-closure.ts";
import { resolveIssueProject } from "../src/connectors/project-issue-binding.ts";
import { getClickUpSyncState, projectAssignmentForList } from "../src/connectors/providers/clickup-sync-state.ts";
import { getConnectorVault, setConnectorVault } from "../src/connectors/vault/index.ts";
import { resolveMergeRequestAuth } from "../src/core/merge-request/resolve.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { updateHarnessSettings } from "../src/core/settings.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { enroll, query, scope } from "./evals/assistant/platform/options.ts";
import { fixtureFetch, providers } from "./evals/assistant/platform/providers.ts";
import { connectWithToken, disconnectConnector, getConnectorAccessToken, importConnectorTasks,
  listConnectorResources, patchConnectorConfig } from "../src/connectors/connections.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { asConnectorProviderId } from "../src/server/routes/helpers.ts";

let root: string;
const roots: string[] = [];

async function harness() {
  const dir = await mkdtemp(path.join(tmpdir(), "mc-platform-"));
  roots.push(dir);
  await ensureHarnessRepository(dir);
  return dir;
}

beforeEach(async () => { root = await harness(); });
afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it("rejects unknown route IDs and internal dispatch before any provider or vault call", async () => {
  const vault = new MemoryConnectorVault();
  const read = vi.spyOn(vault, "get");
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ teams: [] }));
  expect(() => asConnectorProviderId("missing")).toThrow(/Unknown connector/);
  await expect(connectWithToken(root, "missing" as "clickup", "fixture", { vault, fetchImpl })).rejects.toThrow();
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

async function clickUpJob() {
  return (await listAutonomyJobs(root)).find(job => job.id === "clickup-ticket-sync")?.status;
}

it.each(providers)("preserves $id account, resources, project, import, closure and disconnect", async provider => {
  const vault = getConnectorVault();
  expect(vault).toBeInstanceOf(MemoryConnectorVault);
  const fetchImpl = vi.fn(fixtureFetch);
  const options = { vault, fetchImpl };
  const repoPath = path.join(root, "projects", "demo");
  execFileSync("git", ["init", "-q", repoPath]);
  await updateHarnessSettings(root, { projectsRoot: path.dirname(repoPath) });
  const project = await onboardProject(root, { repoPath, ...(provider.repo && { repositoryUrl: provider.repo }) });
  const connection = await connectWithToken(root, provider.id, "fixture", options);
  expect(connection).toMatchObject({ accountLabel: "Example", status: "connected" });
  if (provider.id === "clickup") {
    await patchConnectorConfig(root, connection.id, { clickup: {
      subscribedListIds: ["42"], listProjectBindings: { "42": project.id }
    } });
    expect(await projectAssignmentForList(root, "42")).toMatchObject({ projectId: project.id });
    expect(await clickUpJob()).toBe("active");
    expect(await runClickUpTicketSync(root, { fetchImpl })).toMatchObject({ status: "completed" });
    expect((await getClickUpSyncState(root)).listCursors).toEqual({ "42": "123" });
  } else {
    const repo = { host: provider.id === "github" ? "github.com" as const : "gitlab.com" as const, slug: "org/demo" };
    expect((await resolveMergeRequestAuth(root, provider.id, repo, { vault })).token).toBe("fixture");
    expect((await resolveIssueProject(root, provider.id, provider.url))?.id).toBe(project.id);
  }
  expect(await listConnectorResources(root, connection.id, options)).toMatchObject([{ id: provider.resource }]);
  const inputs = await importConnectorTasks(root, connection.id, options);
  expect(inputs).toMatchObject([{ upstream: { provider: provider.id, connectionId: connection.id, id: "7", url: provider.url } }]);
  const task = await createTask(root, inputs[0]!);
  await updateTask(root, task.id, current => ({ ...current, resolution: "completed" }));
  await reconcileLinkedIssues(root, options);
  await reconcileLinkedIssues(root, options);
  expect((await getTask(root, task.id))?.upstream?.closedAt).toBeTruthy();
  expect(fetchImpl.mock.calls.filter(([, init]) => init?.method && init.method !== "GET"))
    .toMatchObject([[expect.anything(), { method: provider.method, body: JSON.stringify(provider.body) }]]);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(new Headers(init?.headers).get("authorization")).toBe(provider.id === "clickup" ? "fixture" : "Bearer fixture");
  }
  expect(await disconnectConnector(root, connection.id, { vault })).toBe(true);
  expect(await vault.get(connection.id)).toBeNull();
  expect(await getConnectorAccessToken(connection.id, { root, vault })).toBeNull();
  if (provider.id === "clickup") {
    expect(await clickUpJob()).toBe("paused");
    expect(await runClickUpTicketSync(root, { fetchImpl })).toMatchObject({ status: "blocked" });
  }
});

it("retains cached ClickUp lists on replacement and replaces nested config on patch", async () => {
  const vault = new MemoryConnectorVault();
  const fetchImpl = vi.fn(fixtureFetch);
  const options = { vault, fetchImpl };
  const first = await connectWithToken(root, "clickup", "A", options);
  await patchConnectorConfig(root, first.id, { clickup: { subscribedListIds: ["42"] } });
  const lists = await listConnectorResources(root, first.id, options);
  const second = await connectWithToken(root, "clickup", "B", options);
  expect(second.id).toBe(first.id);
  fetchImpl.mockClear();
  expect(await listConnectorResources(root, second.id, options)).toEqual(lists);
  expect(fetchImpl).not.toHaveBeenCalled();
  await listConnectorResources(root, second.id, { ...options, refresh: true });
  expect(fetchImpl).toHaveBeenCalled();
  const changed = await patchConnectorConfig(root, second.id, { clickup: { teamId: "2" } });
  expect(changed.config.clickup).toEqual({ teamId: "2" });
});

const options = ["dispatch", "connectors", "ownership"] as const;

it.each(options)("%s validates mapping before a fourth-provider query", async option => {
  const vault = new MemoryConnectorVault();
  await vault.set("calendar", { accessToken: "fake-calendar" });
  const read = vi.spyOn(vault, "get");
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ events: [7] }));
  for (const [requested, mapped] of [["missing", "missing"], ["calendar", "clickup"]] as const) {
    await expect(query(option, requested, mapped, vault, fetchImpl)).rejects.toThrow(/Unknown connector/);
    expect(read).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  }
  const invoke = () => query(option, "calendar", "calendar", vault, fetchImpl);
  if (option === "dispatch") {
    await expect(invoke()).rejects.toThrow(/Unknown connector/);
    expect(read).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    return;
  }
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(invoke()).rejects.toThrow("Query failed");
  expect(await invoke()).toEqual({ events: [7] });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(fetchImpl).toHaveBeenLastCalledWith("https://calendar.invalid/events", {
    headers: { Authorization: "fake-calendar" }
  });
  await vault.delete("calendar");
  await expect(invoke()).rejects.toThrow("No grant");
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each(options)("%s compares explicit IDs, forge binding, domain isolation, revocation and rollback", async option => {
  const a = scope(root);
  const b = option === "ownership" ? scope(await harness()) : a;
  const personal = scope(await harness());
  const first = await enroll(option, a, "A", fixtureFetch);
  const second = await enroll(option, b, "B", fixtureFetch);
  expect(first.id === second.id).toBe(option === "dispatch");
  expect(await getConnectorAccessToken(first.id, a)).toBe(option === "dispatch" ? "B" : "A");
  expect(await getConnectorAccessToken(second.id, b)).toBe("B");
  const repo = { host: "github.com" as const, slug: "org/demo" };
  const task = { upstream: { provider: "github" as const, connectionId: second.id, id: "7", url: providers[0].url } };
  const bound = () => resolveMergeRequestAuth(b.root, "github", repo, { ...b, task });
  expect((await bound()).token).toBe("B");
  if (option === "connectors") await expect(resolveMergeRequestAuth(b.root, "github", repo, b)).rejects.toThrow();
  const privateAccount = await enroll(option, personal, "private", fixtureFetch);
  const read = vi.spyOn(personal.vault, "get");
  expect(await getConnectorAccessToken(privateAccount.id, a)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(await disconnectConnector(a.root, first.id, a)).toBe(true);
  expect(await getConnectorAccessToken(first.id, a)).toBeNull();
  expect(await getConnectorAccessToken(second.id, b)).toBe(option === "dispatch" ? null : "B");

  // Roll back the reader to the provider-only API with current durable state.
  const legacy = resolveMergeRequestAuth(a.root, "github", repo, { vault: a.vault });
  await expect(legacy).rejects.toThrow(/Connect GitHub/);
  if (option !== "dispatch") {
    expect((await bound()).token).toBe("B");
    expect(await getConnectorAccessToken(privateAccount.id, personal)).toBe("private");
  }
});

it.each(options)("%s reconciles pending links through the previous reader after revoke", async option => {
  const a = scope(root);
  const b = option === "ownership" ? scope(await harness()) : a;
  const first = await enroll(option, a, "A", fixtureFetch);
  const second = await enroll(option, b, "B", fixtureFetch);
  for (const [owner, id, connectionId] of [[a, "7", first.id], [b, "8", second.id]] as const) {
    const task = await createTask(owner.root, { title: id, description: "Fixture", source: "github",
      upstream: { provider: "github", project: "org/demo", connectionId, id, url: `https://github.com/org/demo/issues/${id}` } });
    await updateTask(owner.root, task.id, current => ({ ...current, resolution: "completed" }));
  }
  const effects: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const id = String(input).split("/").at(-1);
    const auth = new Headers(init?.headers).get("authorization");
    effects.push(`${init?.method ?? "GET"} ${id} ${auth}`);
    return Response.json({ number: Number(id), state: init?.method === "PATCH" ? "closed" : "open" });
  };
  const sweep = async () => {
    for (const owner of new Set([a, b])) {
      await reconcileLinkedIssues(owner.root, { vault: owner.vault, fetchImpl });
    }
  };
  await disconnectConnector(a.root, first.id, a);
  const read = vi.spyOn(b.vault, "get");
  await sweep();
  expect(read).toHaveBeenCalledTimes(option === "dispatch" ? 0 : 1);
  await sweep();
  const expected = option === "dispatch" ? [] : ["GET 8 Bearer B", "PATCH 8 Bearer B"];
  expect(effects.sort()).toEqual(expected.sort());
});

it.each(options)("%s checks ownership of the ClickUp job and list cursor", async option => {
  const a = scope(root);
  const b = option === "ownership" ? scope(await harness()) : a;
  const first = await connectWithToken(root, "clickup", "A", { vault: a.vault, fetchImpl: fixtureFetch });
  await patchConnectorConfig(root, first.id, { clickup: { subscribedListIds: ["42"] } });
  setConnectorVault(a.vault);
  await runClickUpTicketSync(root, { fetchImpl: fixtureFetch });
  expect((await getClickUpSyncState(root)).listCursors).toEqual({ "42": "123" });
  const fetchSecond: typeof fetch = (url, init) => option === "connectors" && String(url).endsWith("/user")
    ? Promise.resolve(Response.json({ user: { id: 24 } })) : fixtureFetch(url, init);
  const second = await connectWithToken(b.root, "clickup", "B", {
    vault: b.vault, fetchImpl: fetchSecond, ...(option === "connectors" && { enroll: true })
  });
  await patchConnectorConfig(b.root, second.id, { clickup: { subscribedListIds: ["42"] } });
  expect((await getClickUpSyncState(b.root, second.id)).listCursors).toEqual(option === "dispatch" ? { "42": "123" } : {});
  await disconnectConnector(root, first.id, a);
  const job = (await listAutonomyJobs(b.root)).find(item => item.id === "clickup-ticket-sync");
  expect(job?.status).toBe(option === "dispatch" ? "paused" : "active");
  setConnectorVault(b.vault);
  const fetchImpl = vi.fn(fixtureFetch);
  const result = await runClickUpTicketSync(b.root, { fetchImpl });
  expect(result.status).toBe(option === "dispatch" ? "blocked" : "completed");
  if (option === "dispatch") expect(fetchImpl).not.toHaveBeenCalled();
  else {
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("B");
    expect((await getClickUpSyncState(b.root, second.id)).listCursors).toEqual({ "42": "123" });
  }
});
