import { expect, it, onTestFinished, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import type { DecisionChoice } from "../src/assistant/service/memory/correlations.ts";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;

async function session() {
  const view: ViewerSnapshot = { health, items: [{ id: "proposal", revision: 1, title: "Check availability",
    note: "The studio is closing early.", text: "Ask for an earlier slot.",
    decision: { account: "Studio", ref: "internal-decision", priority: "routine", expiresAt: Date.now() + 3600000,
      mail: { revision: "4", excerpt: "We close early." }, event: { revision: "5", resource: "primary",
        title: "Pickup", start: "2027-01-11T13:00:00.000Z", end: "2027-01-11T14:00:00.000Z",
        timeZone: "Europe/Amsterdam", allDay: false },
      draft: { recipient: "orders@example.invalid", body: "Can I collect before lunch?" } } }] };
  const chooseDecision = vi.fn(async (_choice: DecisionChoice, valid: () => boolean) => valid());
  const viewer = await startPrivateViewer({
    health: async () => health, read: async () => structuredClone(view), chooseDecision,
    exited: new Promise<never>(() => {}), subscribe: () => () => {},
  });
  onTestFinished(viewer.stop);
  const post = (token: string, route: string, headers = {}, body?: string) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, ...headers },
    ...(body !== undefined && { body }),
  });
  async function connect() {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    const snapshot: ViewerSnapshot = await (await post(token, "inbox")).json();
    const target = snapshot.items[0]!.decision!.ref;
    const send = (op: string, headers: Record<string, string>, data?: unknown) =>
      post(token, "reviews/" + op, { ...headers, ...(data !== undefined && { "Content-Type": "application/json" }) },
        JSON.stringify(data));
    return { send, target };
  }
  return { view, chooseDecision, connect };
}

it("binds the private edit to one preview, one session and current evidence", async () => {
  const { connect, chooseDecision } = await session();
  const a = await connect();
  const b = await connect();
  expect(a.target).not.toBe("internal-decision");
  expect(a.target).not.toBe(b.target);
  const headers = { "X-Target": a.target, "X-Action": "edit" };
  const body = "How about Monday?\nMany thanks.";
  expect((await b.send("preview", headers, { body })).status).toBe(403);
  expect((await a.send("preview", headers, { body, recipient: "other@example.invalid" })).status).toBe(422);
  const response = await a.send("preview", headers, { body });
  expect(response.status).toBe(200);
  const preview = await response.json();
  expect(preview.body).toBe(body);
  const approve = { "X-Review": preview.review };
  expect((await a.send("confirm", approve, { body: "different" })).status).toBe(422);
  expect((await b.send("confirm", approve)).status).toBe(409);
  expect(chooseDecision).not.toHaveBeenCalled();
  expect((await a.send("confirm", approve)).status).toBe(204);
  expect((await a.send("confirm", approve)).status).toBe(204);
  expect(chooseDecision).toHaveBeenCalledExactlyOnceWith({
    requestId: expect.any(String), ref: "internal-decision", action: "edit", body,
  }, expect.any(Function));
});

it("invalidates pending feedback on new evidence or a different draft and rejects unrelated operations", async () => {
  const { connect, chooseDecision, view } = await session();
  const { send, target } = await connect();
  const command = (action: string) => ({ "X-Target": target, "X-Action": action });
  expect((await send("preview", command("send"))).status).toBe(403);
  expect((await send("preview", command("enable"))).status).toBe(403);
  expect((await send("preview", command("rate"), { body: "edit" })).status).toBe(422);
  const rating = await (await send("preview", command("rate"))).json();
  const { review } = await (await send("preview", command("edit"), { body: "Please call." })).json();
  expect((await send("confirm", { "X-Review": rating.review })).status).toBe(409);
  expect((await send("cancel", { "X-Review": review })).status).toBe(204);
  expect((await send("confirm", { "X-Review": review })).status).toBe(409);
  const stale = await (await send("preview", command("reject"))).json();
  view.items[0]!.decision!.mail.revision = "7";
  expect((await send("confirm", { "X-Review": stale.review })).status).toBe(409);
  expect((await send("preview", command("rate"))).status).toBe(409);
  expect(chooseDecision).not.toHaveBeenCalled();
});
