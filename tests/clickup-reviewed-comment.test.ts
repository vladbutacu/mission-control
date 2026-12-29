import { expect, it } from "vitest";
import { createReviewedClickUpComment } from "../src/connectors/providers/clickup-client.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { verifyReviewedClickUpComment, recordReviewedClickUpCommentId, beginReviewedClickUpComment, cancelPreparedClickUpComment, getClickUpSyncState, prepareReviewedClickUpComment, updateClickUpSyncState } from "../src/connectors/providers/clickup-sync-state.ts";

it("returns the provider comment identity and URL after creating a reviewed comment", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const result = await createReviewedClickUpComment({ token: "fake", taskId: "task-1", text: "Progress reviewed.",
    fetchImpl: async (input, init) => {
      requests.push({ url: String(input), ...(init ? { init } : {}) });
      return Response.json({ id: "comment-9", url: "https://unexpected.invalid/comment-9" });
    } });

  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe("https://api.clickup.com/api/v2/task/task-1/comment");
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ comment_text: "Progress reviewed." });
  expect(result).toEqual({ id: "comment-9", url: "https://app.clickup.com/t/task-1?comment=comment-9" });
});

it("keeps uncertain comments durable and reserves one pending write per ClickUp task", async () => {
  const root = await mkdtemp(join(tmpdir(), "clickup-reviewed-"));
  try {
    await ensureHarnessRepository(root);
    await saveConnection(root, { id: "clickup-review", providerId: "clickup", status: "connected", authMethod: "token",
      accountLabel: "Workspace", connectedAt: new Date().toISOString(), config: { clickup: {} } });
    await updateClickUpSyncState(root, state => ({ ...state, tasks: {
      one: { clickUpTaskId: "one", harnessTaskId: "h-one", listId: "list", triggerSource: "description" },
      two: { clickUpTaskId: "two", harnessTaskId: "h-two", listId: "list", triggerSource: "description" }
    } }), "clickup-review");
    const entry = { attempt: "attempt-1", connectionId: "clickup-review", clickUpTaskId: "one", harnessTaskId: "h-one",
      listId: "list", text: "Progress reviewed.", state: "prepared" as const, createdAt: "2026-01-01T00:00:00.000Z" };
    expect(await prepareReviewedClickUpComment(root, entry)).toBe(true);
    expect(await prepareReviewedClickUpComment(root, { ...entry, attempt: "attempt-2" })).toBe(true);
    expect(await beginReviewedClickUpComment(root, { ...entry, state: "pending" })).toBe(false);
    expect(await beginReviewedClickUpComment(root, { ...entry, attempt: "attempt-2", state: "pending" })).toBe(true);
    const other = { ...entry, attempt: "attempt-3", clickUpTaskId: "two", harnessTaskId: "h-two" };
    expect(await prepareReviewedClickUpComment(root, other)).toBe(true);
    expect(await beginReviewedClickUpComment(root, { ...other, state: "pending" })).toBe(true);
    expect((await getClickUpSyncState(root, "clickup-review")).reviewedComments?.["attempt-2"]).toMatchObject({ state: "pending", text: "Progress reviewed." });
    expect(await cancelPreparedClickUpComment(root, "clickup-review", "attempt-2")).toBe(false);
    expect(await recordReviewedClickUpCommentId(root, "clickup-review", "attempt-2", "known", "actual")).toBe(true);
    expect(await verifyReviewedClickUpComment(root, "clickup-review", "attempt-2", "other", "manual")).toBe(false);
    expect(await verifyReviewedClickUpComment(root, "clickup-review", "attempt-2", "known", "actual")).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
