import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { getClickUpSyncState, updateClickUpSyncState } from "../src/connectors/providers/clickup-sync-state.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { createServer } from "../src/server/app.ts";

const connectionId = "review-account";
const path = "/api/clickup/reviewed-comment/";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "reviewed-clickup-route-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function fixture() {
  const vault = new MemoryConnectorVault();
  await saveConnection(root, { id: connectionId, status: "connected", authMethod: "token", providerId: "clickup",
    accountLabel: "Example", config: { clickup: { teamId: "7", subscribedListIds: ["11"] } }, connectedAt: new Date().toISOString() });
  await vault.set(connectionId, { accessToken: "fixture" });
  const task = await createTask(root, { title: "Verify export", description: "Private request", source: "clickup",
    upstream: { provider: "clickup", id: "abc", listId: "11", connectionId, url: "https://app.clickup.com/t/abc" } });
  const target = { id: "abc", name: "Verify export", list: { id: "11", name: "Issues" },
    team_id: "7", status: { type: "open" }, date_updated: "1000" };
  const writes: unknown[] = [];
  const provider = { readback: true, user: 41, author: 41, date: "", timeout: false, limited: false, prior: false, onLookup: async () => {} };
  const text = "The export check passed.";
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin !== "https://api.clickup.com") throw Error("Unexpected destination");
    if (url.pathname.endsWith("/team")) return Response.json({ teams: [{ id: "7", name: "Example" }] });
    if (url.pathname.endsWith("/user")) {
      await provider.onLookup();
      return Response.json({ user: { id: provider.user } });
    }
    const second = url.pathname.includes("/task/def");
    if (url.pathname.endsWith("/task/def")) return Response.json({ ...target, id: "def" });
    if (url.pathname.endsWith("/task/abc")) return Response.json(target);
    if (!second && !url.pathname.endsWith("/task/abc/comment")) throw Error("Unexpected operation");
    if (init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      if (provider.limited) return Response.json({}, { status: 429 });
      if (provider.timeout) throw Error("No response after submission");
      return Response.json({ id: second ? "456" : "123" });
    }
    if (!provider.prior && writes.length < (second ? 2 : 1)) return Response.json({ comments: [] });
    return Response.json({ comments: [{ id: second ? "456" : provider.readback ? "123" : "another", user: { id: provider.author },
      date: provider.date || String(Date.now()), comment_text: text }] });
  });
  const post = (action: string, body: object) => request(createServer({ root, testMode: true, vault }))
    .post(path + action).set({ Host: "127.0.0.1:6789", Origin: "http://127.0.0.1:6789" }).send(body);
  const preview = await post("preview", { taskId: task.id }).expect(200);
  expect(JSON.stringify(preview.body)).not.toContain("Private request");
  const payload = { taskId: task.id, attempt: preview.body.attempt, connectionId, text, authorize: true, confirm: true };
  return { vault, provider, target, payload, writes, post };
}

it("posts only the reviewed text once, including across simultaneous confirmations", async () => {
  const { post, payload, writes } = await fixture();
  await post("submit", { ...payload, authorize: false }).expect(400);
  await post("submit", { ...payload, text: "@mc start this again" }).expect(400);
  await post("submit", { ...payload, confirm: false }).expect(400);
  const results = await Promise.all([post("submit", payload), post("submit", payload)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(results.find(r => r.status === 200)?.body).toMatchObject({ state: "verified", url: expect.stringContaining("123") });
  await post("submit", payload).expect(409);
  expect(writes).toEqual([{ comment_text: payload.text }]);
  expect((await getClickUpSyncState(root, connectionId)).tasks).toEqual({});
});

it("rejects a changed destination or lost permission after review", async () => {
  const { target, post, payload, vault, writes } = await fixture();
  target.list.id = "22";
  await post("submit", payload).expect(409);
  target.list.id = "11";
  await vault.delete(connectionId);
  await post("submit", payload).expect(403);
  expect(writes).toEqual([]);
});

it("recovers by provider identity after restart and ignores an equal comment with another ID", async () => {
  const { provider, post, payload, writes } = await fixture();
  provider.readback = false;
  expect((await post("submit", payload).expect(200)).body.state).toBe("pending");
  const lookup = { attempt: payload.attempt, connectionId };
  expect((await post("reconcile", lookup).expect(200)).body.state).toBe("pending");
  provider.readback = true;
  expect((await post("reconcile", lookup).expect(200)).body.state).toBe("verified");
  expect(writes).toHaveLength(1);
});

it("keeps a lost POST response unresolved without posting again", async () => {
  const { provider, post, payload, writes } = await fixture();
  provider.timeout = true;
  provider.author = 99;
  expect((await post("submit", payload).expect(200)).body.state).toBe("pending");
  await post("submit", payload).expect(409);
  expect((await post("reconcile", { attempt: payload.attempt, connectionId }).expect(200)).body.state).toBe("pending");
  provider.author = 41;
  provider.date = "1000";
  const lookup = { attempt: payload.attempt, connectionId };
  expect((await post("reconcile", lookup).expect(200)).body.state).toBe("pending");
  provider.date = "";
  const result = await post("reconcile", lookup).expect(200);
  expect(result.body).toMatchObject({ state: "candidate", commentId: "123", url: expect.stringContaining("123") });
  expect((await post("reconcile", { ...lookup, confirmCommentId: "another" }).expect(200)).body.state).toBe("candidate");
  expect((await post("reconcile", { ...lookup, confirmCommentId: "123" }).expect(200)).body.state).toBe("verified");
  expect(writes).toHaveLength(1);
});

it("replaces an abandoned preview and cancels without sending", async () => {
  const { post, payload, vault, writes } = await fixture();
  const next = await post("preview", { taskId: payload.taskId }).expect(200);
  expect(next.body.attempt).not.toBe(payload.attempt);
  await post("submit", payload).expect(409);
  await request(createServer({ root, testMode: true, vault }))
    .delete(path + "preview/" + next.body.attempt)
    .set({ Host: "127.0.0.1:6789", Origin: "http://127.0.0.1:6789" }).send({ connectionId }).expect(204);
  await post("submit", { ...payload, attempt: next.body.attempt }).expect(409);
  expect(writes).toEqual([]);
});

it("requires a fresh review when the ClickUp account or task changed", async () => {
  const { post, provider, target, payload, writes } = await fixture();
  provider.user = 99;
  await post("submit", payload).expect(409);
  provider.user = 41;
  target.date_updated = "2000";
  await post("submit", payload).expect(409);
  expect(writes).toEqual([]);
});

it("does not mistake a preexisting comment for a lost submission", async () => {
  const { post, payload, provider, writes } = await fixture();
  provider.prior = true;
  provider.timeout = true;
  await post("submit", payload).expect(200);
  expect((await post("reconcile", { attempt: payload.attempt, connectionId }).expect(200)).body.state).toBe("pending");
  expect(writes).toHaveLength(1);
});

it("rejects a relink that happens while checking the ClickUp account", async () => {
  const { post, payload, provider, writes } = await fixture();
  provider.onLookup = async () => {
    await updateTask(root, payload.taskId, task => ({ ...task, upstream: {
      provider: "clickup", id: "def", listId: "11", connectionId, url: "https://app.clickup.com/t/def" } }));
  };
  await post("submit", payload).expect(409);
  expect(writes).toEqual([]);
});

it("allows fresh review after a definitive rate limit rejection", async () => {
  const { post, payload, provider, writes } = await fixture();
  provider.limited = true;
  expect((await post("submit", payload)).status).toBe(429);
  await post("preview", { taskId: payload.taskId }).expect(200);
  expect(writes).toHaveLength(1);
});

it("recovers a verified link and distinguishes identical comments on two tasks without changing pending sync", async () => {
  const { post, payload, vault, writes } = await fixture();
  const pendingComment = { attempt: "older", clickUpTaskId: "old", harnessTaskId: "local", kind: "pickup" as const };
  await updateClickUpSyncState(root, state => ({ ...state, pendingComment }), connectionId);
  await post("submit", payload).expect(200);
  const reopened = await request(createServer({ root, testMode: true, vault }))
    .get(path + "pending/" + payload.taskId).set({ Host: "127.0.0.1:6789", Origin: "http://127.0.0.1:6789" }).expect(200);
  expect(reopened.body).toMatchObject({ state: "verified", url: expect.stringContaining("123") });
  const task = await createTask(root, { title: "Next ticket", description: "Another report", source: "clickup",
    upstream: { provider: "clickup", id: "def", listId: "11", connectionId, url: "https://app.clickup.com/t/def" } });
  const preview = await post("preview", { taskId: task.id }).expect(200);
  const second = await post("submit", { ...payload, taskId: task.id, attempt: preview.body.attempt }).expect(200);
  expect(second.body.url).toContain("456");
  expect(writes).toHaveLength(2);
  expect((await getClickUpSyncState(root, connectionId)).pendingComment).toEqual(pendingComment);
});

it("requires a second decision only when the final edited text repeats a verified update", async () => {
  const { post, payload, writes } = await fixture();
  await post("submit", payload).expect(200);
  const review = await post("preview", { taskId: payload.taskId }).expect(200);
  const next = { ...payload, attempt: review.body.attempt };
  expect((await post("submit", next).expect(200)).body.state).toBe("repeat");
  expect(writes).toHaveLength(1);
  await post("submit", { ...next, repeatAcknowledged: true }).expect(200);
  expect(writes).toHaveLength(2);
});

it.each(["startedAt", "completedAt"] as const)("invalidates the review after removal of %s", async field => {
  const { post, payload, writes } = await fixture();
  await updateTask(root, payload.taskId, task => ({ ...task, startedAt: "2026-01-02T10:00:00Z",
    completedAt: "2026-01-02T11:00:00Z", resolution: "completed" }));
  const preview = await post("preview", { taskId: payload.taskId }).expect(200);
  await updateTask(root, payload.taskId, task => {
    const changed = { ...task };
    delete changed[field];
    return changed;
  });
  await post("submit", { ...payload, attempt: preview.body.attempt }).expect(409);
  expect(writes).toEqual([]);
});
