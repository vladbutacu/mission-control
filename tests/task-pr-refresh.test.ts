import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { connectWithToken } from "../src/connectors/connections.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import express from "express";
import request from "supertest";
import { createTaskPrRefreshRouter } from "../src/server/routes/task-pr-refresh.ts";
import { refreshTaskPr } from "../src/core/tasks/pr-refresh.ts";

describe("ticket PR refresh", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mc-pr-refresh-"));
    await ensureHarnessRepository(root);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: 21, login: "octocat" })));
    await connectWithToken(root, "github", "ghp_token");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  async function taskForRefresh() {
    const task = await createTask(root, { title: "PR handoff", description: "Test", workflowId: "code-feature", source: "manual" });
    return updateTask(root, task.id, current => ({
      ...current, repoPath: root,
      mergeRequest: { provider: "github", number: 42, url: "https://github.com/acme/app/pull/42", state: "open" }
    }));
  }

  it.each([["open", false, undefined], ["closed", false, undefined], ["closed", true, "completed"]] as const)(
    "persists %s merged=%s without starting work", async (state, merged, resolution) => {
      const task = await taskForRefresh();
      const fetchImpl = vi.fn(async (url: string) => String(url).includes("/reviews")
        ? Response.json([{ id: 51, state: "CHANGES_REQUESTED", commit_id: "abc", user: { id: 1, login: "reviewer" }, body: "Fix it" }])
        : Response.json({ state, merged, draft: false, html_url: task.mergeRequest!.url, head: { sha: "abc" } })) as typeof fetch;
      const result = await refreshTaskPr(root, task, { fetchImpl });
      const stored = await getTask(root, task.id);
      expect(result.outcome).toBe(merged ? "merged" : state === "closed" ? "closed" : "open");
      expect(stored?.resolution).toBe(resolution);
      expect(stored?.workflowRun).toEqual(task.workflowRun);
      expect(stored?.messages).toEqual(task.messages);
      expect(stored?.steeringCommands).toEqual(task.steeringCommands);
      if (state === "open") expect(stored?.forgeReview?.status).toBe("changes_requested");
    }
  );

  it("returns only the outcome from the route and rejects missing tickets", async () => {
    const task = await taskForRefresh();
    const app = express();
    app.use("/api", createTaskPrRefreshRouter({ root } as Parameters<typeof createTaskPrRefreshRouter>[0]));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ state: "closed", merged: true })));
    const response = await request(app).post(`/api/tasks/${task.id}/refresh-pr`).expect(200);
    expect(response.body).toEqual({ outcome: "merged" });
    expect((await getTask(root, task.id))?.resolution).toBe("completed");
    await request(app).post("/api/tasks/missing/refresh-pr").expect(404);
  });

  it("does not complete a ticket on an unconfirmed provider response", async () => {
    const task = await taskForRefresh();
    const fetchImpl = vi.fn(async () => Response.json({ state: "closed", merged: "false" })) as typeof fetch;
    expect((await refreshTaskPr(root, task, { fetchImpl })).outcome).toBe("unknown");
    expect((await getTask(root, task.id))?.resolution).toBeUndefined();
  });

  it("preserves known review and merge state when the provider is unavailable", async () => {
    const task = await taskForRefresh();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 })) as typeof fetch;
    expect((await refreshTaskPr(root, task, { fetchImpl })).outcome).toBe("unknown");
    expect((await getTask(root, task.id))?.mergeRequest?.state).toBe("open");
    expect((await getTask(root, task.id))?.resolution).toBeUndefined();
  });

  it.each(["cancelled", "closed"] as const)("preserves newer %s state", async change => {
    const task = await taskForRefresh();
    await updateTask(root, task.id, current => change === "cancelled"
      ? { ...current, resolution: "cancelled" }
      : { ...current, mergeRequest: { ...current.mergeRequest!, state: "closed" } });
    const fetchImpl = vi.fn(async (url: string) => Response.json(url.includes("/reviews") ? [] : {
      state: "open", merged: change === "cancelled", html_url: task.mergeRequest!.url
    })) as typeof fetch;
    await refreshTaskPr(root, task, { fetchImpl });
    const saved = await getTask(root, task.id);
    expect(change === "cancelled" ? saved?.resolution : saved?.mergeRequest?.state).toBe(change);
  });

  it("uses a merge confirmed during review lookup", async () => {
    const task = await taskForRefresh();
    let calls = 0;
    const fetchImpl = vi.fn(async (url: string) => Response.json(url.includes("/reviews") ? [] : {
      state: calls ? "closed" : "open", merged: ++calls === 2, html_url: task.mergeRequest!.url
    })) as typeof fetch;
    expect((await refreshTaskPr(root, task, { fetchImpl })).outcome).toBe("merged");
    expect((await getTask(root, task.id))?.resolution).toBe("completed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed merge evidence during the review lookup", async () => {
    const task = await taskForRefresh();
    let calls = 0;
    const fetchImpl = vi.fn(async (url: string) => Response.json(url.includes("/reviews") ? [] : {
      state: "open", merged: ++calls === 1 ? false : "false", html_url: task.mergeRequest!.url
    })) as typeof fetch;
    expect((await refreshTaskPr(root, task, { fetchImpl })).outcome).toBe("unknown");
    expect((await getTask(root, task.id))?.resolution).toBeUndefined();
  });

  it("does not advertise a draft when review details fail", async () => {
    const task = await taskForRefresh();
    const fetchImpl = vi.fn(async (url: string) => url.includes("/reviews")
      ? new Response(null, { status: 503 }) : Response.json({ state: "open", merged: false, draft: true })) as typeof fetch;
    expect((await refreshTaskPr(root, task, { fetchImpl })).outcome).toBe("unknown");
    expect((await getTask(root, task.id))?.forgeReview?.status).toBe("unknown");
  });
  it("rejects inconsistent GitHub merge evidence", async () => {
    const task = await taskForRefresh();
    const fetchImpl = vi.fn(async () => Response.json({ state: "open", merged: true })) as typeof fetch;
    expect((await refreshTaskPr(root, task, { fetchImpl })).outcome).toBe("unknown");
    expect((await getTask(root, task.id))?.resolution).toBeUndefined();
  });
});
