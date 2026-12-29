import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { onboardProject } from "../src/core/projects/registry.ts";
import { listTasks } from "../src/core/tasks/tasks.ts";
import * as vaultApi from "../src/connectors/vault/index.ts";
import * as power from "../src/autonomy/power.ts";
import * as discovery from "../src/connectors/issue-discovery.ts";
import { listAutonomyJobs, runAutonomyJob } from "../src/autonomy/jobs.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmRoot } from "./helpers/rm-root.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { identityFor } from "../src/connectors/enrollment.ts";
import { configureAutomation } from "../src/connectors/automation-sources.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { runSourcePoll } from "../src/autonomy/handlers/source-poll.ts";
import { readPollStatus } from "../src/connectors/source-poll-state.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "source-poll-")); await ensureHarnessRepository(root); });
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); await rmRoot(root); });

it("does not poll connected accounts without explicit source enrollment", async () => {
  await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const fetcher = vi.fn(async () => { throw Error("Unexpected provider request"); });
  vi.stubGlobal("fetch", fetcher);
  expect(await runSourcePoll(root)).toMatchObject({ status: "completed" });
  expect(fetcher).not.toHaveBeenCalled();
  expect(await readPollStatus(root, "gh")).toEqual([]);
});

it("polls only enrolled sources and records failures without reporting success", async () => {
  const account = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input); calls.push(url);
    if (url === "https://api.github.com/repos/acme/demo") return Response.json({ full_name: "acme/demo", owner: { login: "acme" }, name: "demo" },
      { headers: { Date: "Wed, 01 Jan 2025 00:00:00 GMT" } });
    return new Response("", { status: 429, headers: { "Retry-After": "900" } });
  });
  await configureAutomation(root, account.id, { source: "acme/demo", enabled: true, authors: [] }, { vault });
  expect(await runSourcePoll(root, { vault })).toMatchObject({ status: "blocked" });
  expect(calls.every(url => url.startsWith("https://api.github.com/repos/acme/demo"))).toBe(true);
  const failed = (await readPollStatus(root, "gh"))[0]!;
  expect(failed).toMatchObject({ source: "acme/demo", state: "failed", retryAt: expect.any(String) });
  await configureAutomation(root, "gh", { source: "acme/demo", enabled: true, paused: true, authors: [] }, { vault });
  expect((await readPollStatus(root, "gh"))[0]?.state).toBe("paused");
  await configureAutomation(root, "gh", { source: "acme/demo", enabled: true, paused: false, authors: [] }, { vault });
  expect((await readPollStatus(root, "gh"))[0]?.retryAt).toBe(failed.retryAt);
  const count = calls.length;
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
  await runSourcePoll(root, { vault });
  expect(calls).toHaveLength(count);
});

it("publishes only selected source results to Backlog and waits until the next interval", async () => {
  const account = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input); calls.push(url);
    if (url === "https://api.github.com/repos/acme/demo") return Response.json({
      full_name: "acme/demo", owner: { login: "acme" }, name: "demo"
    }, { headers: { Date: "Wed, 01 Jan 2025 00:00:00 GMT" } });
    if (url.includes("/issues?")) return Response.json([{
      number: 1, title: "Ordinary issue", state: "open", html_url: "https://github.com/acme/demo/issues/1"
    }]);
    if (url.includes("/dependencies/")) return Response.json([]);
    if (url.endsWith("/graphql")) return Response.json({ data: { repository: { issue: {
      number: 1, state: "OPEN", body: "", author: { __typename: "User", databaseId: 99 }, lastEditedAt: null,
      labels: { nodes: [] }, comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }
    } } } });
    throw Error("Unexpected request");
  });
  await configureAutomation(root, account.id, { source: "acme/demo", enabled: true, authors: [] }, { vault });
  expect(await runSourcePoll(root, { vault })).toMatchObject({ status: "completed" });
  const { cachedDiscovery } = await import("../src/connectors/discovery-coverage.ts");
  const cached = await cachedDiscovery<{ upstream: { id: string } }>(root, account, "issues");
  expect(cached?.inputs.map(row => row.upstream.id)).toEqual(["1"]);
  expect(await readPollStatus(root, "gh")).toMatchObject([{ source: "acme/demo", state: "waiting", lastSuccessAt: expect.any(String) }]);
  const count = calls.length;
  await runSourcePoll(root, { vault });
  expect(calls).toHaveLength(count);
  expect(calls.every(url => url.startsWith("https://api.github.com/repos/acme/demo") || url.endsWith("/graphql"))).toBe(true);
});

it("polls a selected GitLab project directly and rejects revoked enrollment during the scan", async () => {
  const account = await saveConnection(root, { id: "gl", providerId: "gitlab", status: "connected",
    authMethod: "token", identity: identityFor("gitlab", 9, 1), connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gl", { accessToken: "fixture" });
  let revoke = false;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input); calls.push(url);
    if (url === "https://gitlab.com/api/v4/projects/73") return Response.json({
      id: 73, path_with_namespace: "group/one"
    }, { headers: { Date: "Wed, 01 Jan 2025 00:00:00 GMT" } });
    if (url.includes("/projects/73/issues?")) {
      if (revoke) await configureAutomation(root, "gl", { source: "73", enabled: false, authors: [] }, { vault });
      return Response.json([{ iid: 1, title: "Ordinary", state: "opened", web_url: "https://gitlab.com/group/one/-/issues/1" }]);
    }
    if (url.includes("/projects/73/issues/1/links")) return Response.json([]);
    if (url.includes("/projects/73/issues/1/notes")) return Response.json([]);
    if (url === "https://gitlab.com/api/v4/projects/73/issues/1") return Response.json({
      project_id: 73, iid: 1, state: "opened", labels: [], description: "", last_edited_at: null,
      web_url: "https://gitlab.com/group/one/-/issues/1"
    });
    throw Error("Unexpected request");
  });
  await configureAutomation(root, account.id, { source: "73", enabled: true, authors: [] }, { vault });
  revoke = true;
  await runSourcePoll(root, { vault });
  const { cachedDiscovery } = await import("../src/connectors/discovery-coverage.ts");
  expect(await cachedDiscovery(root, account, "issues")).toBeNull();
  expect(await readPollStatus(root, "gl")).toEqual([]);
  expect(calls.every(url => url.startsWith("https://gitlab.com/api/v4/projects/73"))).toBe(true);
});

it("preserves an in-flight manual scan when selected results try to publish", async () => {
  const account = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const { scanDiscovery, publishSelectedDiscovery } = await import("../src/connectors/discovery-coverage.ts");
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const manual = scanDiscovery(root, account, "issues", undefined, (row: string) => row, async scan => {
    enter();
    await wait;
    scan.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return ["manual"];
  });
  await entered;
  try {
    await expect(publishSelectedDiscovery(root, account, ["poll"], row => row, () => true, async () => {}, new Date().toISOString()))
      .rejects.toThrow(/manual discovery/i);
  } finally { finish(); }
  expect((await manual).inputs).toEqual(["manual"]);
});

it("runs the scheduled job after a sleep, starts eligible work once, and leaves blockers and ordinary issues idle", async () => {
  const checkout = join(root, "repo");
  await mkdir(checkout);
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  const project = await onboardProject(root, { repoPath: checkout, repositoryUrl: "https://github.com/acme/demo" });
  await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  vi.spyOn(vaultApi, "getConnectorVault").mockReturnValue(vault);
  const wake = vi.spyOn(power, "fullWake").mockResolvedValue(false);
  vi.spyOn(power, "sleepCounter").mockResolvedValue(undefined);
  const calls: string[] = [];
  let extra = false;
  const issue = (n: number) => ({ number: n, title: "Issue " + n, state: "open",
    html_url: "https://github.com/acme/demo/issues/" + n, body: "" });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); calls.push(url);
    if (url === "https://api.github.com/repos/acme/demo") return Response.json({
      full_name: "acme/demo", owner: { login: "acme" }, name: "demo"
    }, { headers: { Date: "Wed, 01 Jan 2025 00:00:00 GMT" } });
    if (url.includes("/issues?")) return Response.json((extra ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]).map(issue));
    if (url.includes("/dependencies/blocked_by")) return Response.json(url.includes("/3/") ?
      [{ number: 8, state: "open", html_url: "https://github.com/acme/demo/issues/8" }] : []);
    if (url.includes("/dependencies/")) return Response.json([]);
    if (url.endsWith("/graphql")) {
      const n = JSON.parse(String(init?.body)).variables.number as number;
      const author = { __typename: "User", databaseId: 99 };
      return Response.json({ data: { repository: { issue: {
        number: n, state: "OPEN", body: "", author, lastEditedAt: null,
        labels: { nodes: n === 1 || n === 3 || n === 5 ? [{ name: "MC" }] : [] },
        comments: { nodes: n === 2 ? [{ id: "comment-2", body: "@mc plan", author,
          createdAt: "2025-01-02T00:00:00Z", lastEditedAt: null }] : [],
          pageInfo: { hasNextPage: false, endCursor: null } }
      } } } });
    }
    const match = /\/issues\/(\d+)$/.exec(url);
    if (match) return Response.json(issue(Number(match[1])));
    throw Error("Unexpected request");
  });
  await configureAutomation(root, "gh", { source: "acme/demo", enabled: true, authors: [] }, { vault });
  vi.useFakeTimers({ toFake: ["Date"] });
  const job = (await listAutonomyJobs(root)).find(row => row.id === "source-issue-poll")!;
  const due = job.nextRunAt!;
  vi.setSystemTime(Date.parse(due) + 60_000);
  expect((await runAutonomyJob(root, job.id, { scheduledAt: due })).status).toBe("blocked");
  expect(await listTasks(root)).toHaveLength(0);
  wake.mockResolvedValue(true);
  expect((await runAutonomyJob(root, job.id, { scheduledAt: due })).status).toBe("completed");
  const { projectBacklogSnapshot } = await import("../src/connectors/project-backlog.ts");
  const backlog = await projectBacklogSnapshot(root);
  expect(backlog.rows.find(row => row.number === "4")).toMatchObject({ stale: false, readiness: "ready" });
  expect((await listTasks(root)).map(task => [task.projectId, task.upstream?.id]).sort())
    .toEqual([[project.id, "1"], [project.id, "2"]]);
  const start = discovery.startDiscoveredIssue;
  let lost = false;
  vi.spyOn(discovery, "startDiscoveredIssue").mockImplementation(async (...args) => {
    const task = await start(...args);
    if (!lost && String(args[2]).includes('"5"')) {
      lost = true;
      throw Error("Response lost");
    }
    return task;
  });
  extra = true;
  const next = (await listAutonomyJobs(root)).find(row => row.id === job.id)!.nextRunAt!;
  vi.setSystemTime(Date.parse(next) + 1000);
  expect((await runAutonomyJob(root, job.id, { scheduledAt: next })).status).toBe("blocked");
  expect(lost).toBe(true);
  expect(await listTasks(root)).toHaveLength(3);
  const retry = (await listAutonomyJobs(root)).find(row => row.id === job.id)!.nextRunAt!;
  vi.setSystemTime(Date.parse(retry) + 1000);
  expect((await runAutonomyJob(root, job.id, { scheduledAt: retry })).status).toBe("completed");
  expect(await listTasks(root)).toHaveLength(3);
  expect(calls.every(url => url.startsWith("https://api.github.com/repos/acme/demo") || url.endsWith("/graphql"))).toBe(true);
});

it("rejects older selected results after a newer manual scan completed", async () => {
  const account = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const { scanDiscovery, publishSelectedDiscovery, cachedDiscovery } = await import("../src/connectors/discovery-coverage.ts");
  await scanDiscovery(root, account, "issues", undefined, (row: string) => row, async scan => {
    scan.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return ["new"];
  });
  await expect(publishSelectedDiscovery(root, account, ["old"], row => row, () => true, async () => {},
    "2000-01-01T00:00:00Z")).rejects.toThrow(/newer discovery/i);
  expect((await cachedDiscovery<string>(root, account, "issues"))?.inputs).toEqual(["new"]);
});

it("starts only eligible GitLab issues from the selected project", async () => {
  const checkout = join(root, "gitlab-repo");
  await mkdir(checkout);
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  const project = await onboardProject(root, { repoPath: checkout, repositoryUrl: "https://gitlab.com/group/one" });
  await saveConnection(root, { id: "gl", providerId: "gitlab", status: "connected",
    authMethod: "token", identity: identityFor("gitlab", 9, 1), connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gl", { accessToken: "fixture" });
  const calls: string[] = [];
  const issue = (iid: number) => ({ project_id: 73, iid, title: "Issue " + iid, state: "opened",
    web_url: "https://gitlab.com/group/one/-/issues/" + iid, labels: iid === 1 || iid === 3 ? ["MC"] : [],
    description: "", last_edited_at: null });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input); calls.push(url);
    if (url === "https://gitlab.com/api/v4/projects/73") return Response.json({
      id: 73, path_with_namespace: "group/one"
    }, { headers: { Date: "Wed, 01 Jan 2025 00:00:00 GMT" } });
    if (url.includes("/projects/73/issues?")) return Response.json([1, 2, 3, 4].map(issue));
    if (url.endsWith("/users/9")) return Response.json({ id: 9, bot: false });
    if (url.includes("/notes?")) return Response.json(url.includes("/issues/2/") ? [{
      id: 19, body: "@mc plan", system: false, noteable_type: "Issue", noteable_iid: 2,
      author: { id: 9, bot: false }, created_at: "2025-01-02T00:00:00Z", updated_at: "2025-01-02T00:00:00Z"
    }] : []);
    if (url.endsWith("/links") || url.includes("/links?")) return Response.json(url.includes("/issues/3/") ? [{
      project_id: 73, iid: 8, state: "opened", link_type: "is_blocked_by",
      web_url: "https://gitlab.com/group/one/-/issues/8"
    }] : []);
    const match = /\/projects\/73\/issues\/(\d+)$/.exec(url);
    if (match) return Response.json(issue(Number(match[1])));
    throw Error("Unexpected request");
  });
  await configureAutomation(root, "gl", { source: "73", enabled: true, authors: [] }, { vault });
  expect((await runSourcePoll(root, { vault })).status).toBe("completed");
  expect((await listTasks(root)).map(task => [task.projectId, task.upstream?.id]).sort())
    .toEqual([[project.id, "1"], [project.id, "2"]]);
  expect(calls.every(url => url.startsWith("https://gitlab.com/api/v4/projects/73") ||
    url === "https://gitlab.com/api/v4/users/9")).toBe(true);
});
