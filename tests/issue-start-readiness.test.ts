import { rmRoot } from "./helpers/rm-root.ts";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withFileLock } from "../src/core/infra/fs.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { listTasks } from "../src/core/tasks/tasks.ts";
import { isDaemonQueueCandidate } from "../src/core/tasks/status.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { scanDiscovery } from "../src/connectors/discovery-coverage.ts";
import { startDiscoveredIssue } from "../src/connectors/issue-discovery.ts";
import { issueKey } from "../src/connectors/issue-links.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "issue-start-")); await ensureHarnessRepository(root); });
afterEach(async () => { vi.unstubAllGlobals(); await rmRoot(root); });

async function setup() {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { repoPath, name: "Demo", repositoryUrl: "https://github.com/acme/demo" });
  const connection = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", accountLabel: "Fixture", connectedAt: "fixture", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  const upstream = { provider: "github" as const, connectionId: "gh", project: "acme/demo",
    id: "1", labels: ["bug", "P1"], url: "https://github.com/acme/demo/issues/1" };
  await scanDiscovery(root, connection, "issues", undefined, () => issueKey(upstream), async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return [{ title: "Test", description: "Source", source: "github", upstream }];
  });
  const remote = { closed: false, blocker: false, failed: false };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/dependencies/blocked_by")) {
      if (remote.failed) return new Response("", { status: 403 });
      return Response.json(remote.blocker ? [{ number: 2, state: "open", title: "Block",
        html_url: "https://github.com/acme/demo/issues/2" }] : []);
    }
    if (url.includes("/dependencies/blocking")) return Response.json([]);
    return Response.json({ number: 1, state: remote.closed ? "closed" : "open", title: "Test", body: "Original body" });
  });
  return { vault, key: issueKey(upstream), remote, project };
}

it("rechecks blockers and incomplete reads at pickup, including stale controls", async () => {
  const { vault, key, remote } = await setup();
  await expect(startDiscoveredIssue(root, "gh", key, { vault, expectedProjectId: "previous" })).rejects.toThrow(/project changed/i);
  remote.blocker = true;
  await expect(startDiscoveredIssue(root, "gh", key, { vault })).rejects.toThrow(/block/i);
  remote.blocker = false;
  remote.failed = true;
  await expect(startDiscoveredIssue(root, "gh", key, { vault })).rejects.toThrow(/verif|dependenc/i);
  remote.failed = false;
  remote.closed = true;
  await expect(startDiscoveredIssue(root, "gh", key, { vault })).rejects.toThrow(/closed/i);
  expect(await listTasks(root)).toHaveLength(0);
});

it("serializes concurrent starts and recovers a lost response without approving implementation", async () => {
  const { vault, key, project } = await setup();
  const [first, second] = await Promise.all([
    startDiscoveredIssue(root, "gh", key, { vault }), startDiscoveredIssue(root, "gh", key, { vault })
  ]);
  expect(first.id).toBe(second.id);
  expect((await startDiscoveredIssue(root, "gh", key, { vault })).id).toBe(first.id);
  expect(first.projectId).toBe(project.id);
  expect(first.description).toContain("Original body");
  expect(first.description).toContain("Labels: bug, P1");
  expect(first.workflowRun?.executionPolicy?.reviewPreference).toBe("plan_and_final");
  expect(first.workflowRun?.currentStepId).toBe("plan");
  expect(first.workflowRun?.stepApprovals["implement"]?.status).not.toBe("approved");
  expect(isDaemonQueueCandidate(first, await loadWorkflow(root, "code-feature"))).toBe(true);
  expect(await listTasks(root)).toHaveLength(1);
});

it("holds an issue when its project is paused", async () => {
  const { vault, key, project } = await setup();
  const { updateProject } = await import("../src/core/projects/registry.ts");
  await updateProject(root, project.id, { status: "paused" });
  await expect(startDiscoveredIssue(root, "gh", key, { vault })).rejects.toThrow(/paused/i);
  expect(await listTasks(root)).toHaveLength(0);
});

it("rejects a revoked connection while the final dependency check is in flight", async () => {
  const { vault, key } = await setup();
  const originalFetch = fetch;
  const { getConnection } = await import("../src/connectors/store.ts");
  let revoked = false;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!revoked && String(input).includes("/dependencies/blocked_by")) {
      revoked = true;
      const connection = await getConnection(root, "gh");
      await saveConnection(root, { ...connection!, status: "disconnected" });
    }
    return originalFetch(input, init);
  });
  await expect(startDiscoveredIssue(root, "gh", key, { vault })).rejects.toThrow(/unavailable|changed/i);
  expect(await listTasks(root)).toHaveLength(0);
});

it("does not hold the pickup lock while waiting for provider reads", async () => {
  const { vault, key } = await setup();
  const original = fetch;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("/dependencies/blocked_by")) { entered(); await blocked; }
    return original(input, init);
  });
  const pending = startDiscoveredIssue(root, "gh", key, { vault });
  await started;
  try {
    await withFileLock(root, "data/state/issue-pickup", () => undefined, { maxAttempts: 1, retryDelayMs: 0 });
  } finally { release(); await pending; }
});

it("rejects a ClickUp task with conflicting list assignments even through direct Start", async () => {
  const { project } = await setup();
  const secondPath = join(root, "second");
  await mkdir(secondPath);
  execFileSync("git", ["init", "-q"], { cwd: secondPath });
  const second = await onboardProject(root, { repoPath: secondPath });
  const connection = await saveConnection(root, { id: "cu", providerId: "clickup", status: "connected",
    authMethod: "token", connectedAt: "fixture", config: { clickup: {
      subscribedListIds: ["11", "22"], listProjectBindings: { "11": project.id, "22": second.id }
    } } });
  const vault = new MemoryConnectorVault();
  await vault.set("cu", { accessToken: "fixture" });
  const upstream = { provider: "clickup" as const, connectionId: "cu", id: "abc", listId: "11",
    listIds: ["11", "22"], url: "https://app.clickup.com/t/abc" };
  await scanDiscovery(root, connection, "issues", undefined, () => issueKey(upstream), async options => {
    options.onCoverage?.({ complete: true, startPage: 1, pages: 1, count: 1, nextPage: null, reason: "complete" });
    return [{ title: "Test", description: "Source", source: "clickup", upstream }];
  });
  vi.stubGlobal("fetch", async () => Response.json({ id: "abc", name: "Test", status: { type: "open" },
    list: { id: "11" }, dependencies: [] }));
  await expect(startDiscoveredIssue(root, "cu", issueKey(upstream), { vault })).rejects.toThrow(/list|assign|membership/i);
  expect(await listTasks(root)).toHaveLength(0);
});
