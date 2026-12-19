import { expect, it, onTestFinished, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import type { ReviewChange } from "../src/assistant/service/review-options.ts";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;

async function session() {
  const view: ViewerSnapshot = { health, items: [{
    id: "check", revision: 1, text: "Agreed date", title: "Check progress", note: "Ask for an update",
    followUp: { account: "Studio", dueAt: 123, until: 456, ref: "internal-decision", kind: "checkpoint" },
  }], reviews: [{ account: "Studio", state: "active", minutes: 1440, nextAt: 123,
    expiresAt: 456, lastAt: null, waiting: false, examined: 1, ref: "internal-schedule" }] };
  const adjustReview = vi.fn(async (_input: ReviewChange, allowed: () => boolean) => allowed());
  const impact = { details: 1, reminders: 0, checks: 1, kept: 0, sources: 0, history: 0 };
  const previewReview = vi.fn(async (ref: string, action: string) =>
    ref === "internal-decision" && action === "forget" ? { impact, approval: "private-approval" } : null);
  const viewer = await startPrivateViewer({
    health: async () => health, read: async () => structuredClone(view), adjustReview, previewReview,
    exited: new Promise<never>(() => {}), subscribe: () => () => {},
  });
  onTestFinished(viewer.stop);
  const post = (token: string, route: string, headers = {}) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, ...headers },
  });
  async function connect() {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    const snapshot: ViewerSnapshot = await (await post(token, "inbox")).json();
    return { snapshot, send: (route: string, headers = {}) => post(token, "reviews/" + route, headers) };
  }
  return { connect, view, adjustReview, previewReview, impact };
}

it("binds the review to the session, commitment and exact selected change", async () => {
  const { connect, adjustReview } = await session();
  const { snapshot, send } = await connect();
  const other = await connect();
  expect(JSON.stringify(snapshot)).not.toContain("internal-");
  const target = snapshot.items[0]!.followUp!.ref;
  expect(other.snapshot.items[0]!.followUp!.ref).not.toBe(target);
  const headers = { "X-Target": target, "X-Action": "handled" };
  expect((await other.send("preview", headers)).status).toBe(403);
  expect((await send("preview", { ...headers, "X-Action": "resume" })).status).toBe(403);
  const { review } = await (await send("preview", headers)).json();
  expect(adjustReview).not.toHaveBeenCalled();
  expect((await other.send("confirm", { "X-Review": review })).status).toBe(409);
  expect((await send("confirm", { "X-Review": review })).status).toBe(204);
  expect((await send("confirm", { "X-Review": review })).status).toBe(409);
  expect(adjustReview).toHaveBeenCalledExactlyOnceWith({ action: "handled", ref: "internal-decision" }, expect.any(Function));
});

it("rejects a changed evidence preview and a cancelled cadence change", async () => {
  const { connect, view, adjustReview, previewReview, impact } = await session();
  const { snapshot, send } = await connect();
  const headers = { "X-Target": snapshot.reviews![0]!.ref, "X-Action": "pause" };
  expect((await send("preview", { ...headers, "X-Review": "unused" })).status).toBe(422);
  const paused = await (await send("preview", headers)).json();
  expect((await send("cancel", { "X-Review": paused.review })).status).toBe(204);
  expect((await send("confirm", { "X-Review": paused.review })).status).toBe(409);
  const remove = { "X-Target": snapshot.items[0]!.followUp!.ref, "X-Action": "forget" };
  previewReview.mockResolvedValueOnce(null);
  expect((await send("preview", remove)).status).toBe(409);
  const response = await send("preview", remove);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.impact).toEqual(impact);
  expect(JSON.stringify(result)).not.toContain("private-approval");
  view.items[0]!.revision++;
  expect((await send("confirm", { "X-Review": result.review })).status).toBe(409);
  expect(adjustReview).not.toHaveBeenCalled();
});
