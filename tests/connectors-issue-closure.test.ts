import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileLinkedIssues } from "../src/connectors/issue-closure.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { cancelTask, createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { withIssueClosureLock } from "../src/core/tasks/execution-state.ts";
import { isDaemonQueueCandidate, isTaskResumable, isTaskRunnable } from "../src/core/tasks/status.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import type { HarnessTask } from "../src/core/types.ts";

const github = { provider: "github", project: "owner/repo", id: "17", url: "https://github.com/owner/repo/issues/17" } as const;
const gitlab = { provider: "gitlab", project: "123", id: "9", url: "https://gitlab.com/group/repo/-/issues/9" } as const;
const clickup = { provider: "clickup", id: "abc8", url: "https://app.clickup.com/t/abc8" } as const;

describe("linked issue closure", () => {
  let root: string;
  let vault: MemoryConnectorVault;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mc-issue-closure-"));
    await ensureHarnessRepository(root);
    vault = new MemoryConnectorVault();
  });
  afterEach(async () => { await rm(root, { force: true, recursive: true }); });

  async function linked(upstream: NonNullable<HarnessTask["upstream"]>, updates: Partial<HarnessTask> = {}) {
    await saveConnection(root, { id: upstream.provider, providerId: upstream.provider, status: "connected",
      accountLabel: "Example", connectedAt: new Date().toISOString(), authMethod: "token", config: {} });
    await vault.set(upstream.provider, { accessToken: "test-token" });
    const task = await createTask(root, { source: upstream.provider, description: "Test", title: "Test" });
    return updateTask(root, task.id, (current) => ({ ...current, upstream, ...updates }));
  }

  it("retires queued work after a direct GitHub read confirms closure", async () => {
    const task = await linked(github);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ number: 17, state: "closed" }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("https://api.github.com/repos/owner/repo/issues/17");
    expect(await getTask(root, task.id)).toMatchObject({ resolution: "cancelled", upstream: { closedAt: expect.any(String) } });
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("pauses an open steering attempt before retiring it at a later boundary", async () => {
    const task = await linked(github, { activeSteeringAttempt: { phase: "open", stepId: "implement", runId: "abc", followups: 0 } });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ number: 17, state: "closed" }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(await getTask(root, task.id)).toMatchObject({ pausedAt: expect.any(String), activeSteeringAttempt: { pauseRequestedAt: expect.any(String) } });
    expect((await getTask(root, task.id))?.resolution).toBeUndefined();
    await updateTask(root, task.id, current => ({ ...current, activeSteeringAttempt: { ...current.activeSteeringAttempt!, phase: "finished" } }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect((await getTask(root, task.id))?.resolution).toBe("cancelled");
  });

  it("keeps a closed ticket out of the runnable queue after an in-flight turn settles", async () => {
    const task = await linked({ ...github, closedAt: new Date().toISOString() });
    const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
    expect(isTaskRunnable(task, workflow)).toBe(false);
    expect(isDaemonQueueCandidate(task, workflow)).toBe(false);
    expect(isTaskResumable({ ...task, pausedAt: new Date().toISOString() })).toBe(false);
  });

  it("leaves cancellations local and refuses a GitHub pull request or an unavailable issue", async () => {
    await linked(clickup, { resolution: "cancelled" });
    const task = await linked(github, { resolution: "completed" });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ number: 17, state: "open", pull_request: {} }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await getTask(root, task.id))?.upstream?.error).toMatch(/404/);
    expect((await getTask(root, task.id))?.upstream?.closedAt).toBeUndefined();
  });

  it("retries a rejected GitLab close after rereading the issue and stops after acknowledgement", async () => {
    const task = await linked(gitlab, { resolution: "completed" });
    const opened = () => Response.json({ project_id: 123, iid: 9, state: "opened" });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(opened()).mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(opened()).mockResolvedValueOnce(Response.json({ project_id: 123, iid: 9, state: "closed" }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect((await getTask(root, task.id))?.upstream?.error).toMatch(/403/);
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(fetchImpl.mock.calls[3]).toMatchObject({ 0: "https://gitlab.com/api/v4/projects/123/issues/9",
      1: { method: "PUT", body: JSON.stringify({ state_event: "close" }) } });
    expect((await getTask(root, task.id))?.upstream?.error).toBeUndefined();
    expect((await getTask(root, task.id))?.upstream?.closedAt).toBeTruthy();
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("closes a completed GitHub issue with a state update", async () => {
    const task = await linked(github, { resolution: "completed" });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ number: 17, state: "open" }))
      .mockResolvedValueOnce(Response.json({ number: 17, state: "closed" }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(fetchImpl.mock.calls[1]).toMatchObject({ 0: "https://api.github.com/repos/owner/repo/issues/17",
      1: { method: "PATCH", body: JSON.stringify({ state: "closed" }) } });
    expect((await getTask(root, task.id))?.upstream?.closedAt).toBeTruthy();
  });

  it("sends one upstream write when two sweeps overlap", async () => {
    await linked(github, { resolution: "completed" });
    let writes = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (init?.method !== "PATCH") return Response.json({ number: 17, state: "open" });
      writes++;
      await new Promise(resolve => setTimeout(resolve, 150));
      return Response.json({ number: 17, state: "closed" });
    };
    await Promise.all([reconcileLinkedIssues(root, { vault, fetchImpl }), reconcileLinkedIssues(root, { vault, fetchImpl })]);
    expect(writes).toBe(1);
  });

  it("records cancellation after a previously authorized close already in flight", async () => {
    const task = await linked(github, { resolution: "completed" });
    let cancel: Promise<HarnessTask> | undefined;
    let observed: string | undefined;
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (init?.method !== "PATCH") return Response.json({ number: 17, state: "open" });
      cancel = cancelTask(root, task.id);
      await new Promise(resolve => setTimeout(resolve, 150));
      observed = (await getTask(root, task.id))?.resolution;
      return Response.json({ number: 17, state: "closed" });
    };
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    await cancel;
    expect(observed).toBe("completed");
    expect(await getTask(root, task.id)).toMatchObject({ resolution: "cancelled", upstream: { closedAt: expect.any(String) } });
  });

  it("serializes cancellation even when a legacy issue is linked during the request", async () => {
    const task = await createTask(root, { source: "github", title: "Legacy", description: "Legacy issue" });
    let cancel: Promise<HarnessTask> | undefined;
    await withIssueClosureLock(root, task.id, async () => {
      cancel = cancelTask(root, task.id);
      await new Promise(resolve => setTimeout(resolve, 150));
      await updateTask(root, task.id, current => ({ ...current, upstream: github }));
      expect((await getTask(root, task.id))?.resolution).toBeUndefined();
    });
    expect((await cancel)?.resolution).toBe("cancelled");
  });

  it("reports ClickUp closure as pending when the source has no terminal status", async () => {
    const task = await linked(clickup, { resolution: "completed" });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "abc8", status: { type: "done" }, list: { id: "123" } }))
      .mockResolvedValueOnce(Response.json({ statuses: [{ type: "custom", status: "done" }] }));
    const result = await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(result.status).toBe("blocked");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const persisted = await getTask(root, task.id);
    expect(persisted?.upstream?.closedAt).toBeUndefined();
    expect(persisted?.resolution).toBe("completed");
    expect(persisted?.upstream?.error).toMatch(/no unique closed status/);
  });

  it("uses the current ClickUp list's terminal status for local completion", async () => {
    const task = await linked(clickup, { resolution: "completed" });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "abc8", status: { type: "custom" }, list: { id: "123" } }))
      .mockResolvedValueOnce(Response.json({ statuses: [{ type: "custom", status: "review" }, { type: "closed", status: "shipped" }] }))
      .mockResolvedValueOnce(Response.json({ id: "abc8", status: { type: "closed" } }));
    await reconcileLinkedIssues(root, { vault, fetchImpl });
    expect(fetchImpl.mock.calls[1]?.[0]).toBe("https://api.clickup.com/api/v2/list/123");
    expect(fetchImpl.mock.calls[2]).toMatchObject({ 0: "https://api.clickup.com/api/v2/task/abc8", 1: { method: "PUT", body: JSON.stringify({ status: "shipped" }) } });
    expect((await getTask(root, task.id))?.upstream?.closedAt).toBeTruthy();
  });
});
