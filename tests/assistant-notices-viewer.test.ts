import { expect, it, onTestFinished, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import type { Delivery } from "../src/assistant/service/memory/attention.ts";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;

it("binds a content-free claim to a live, unlocked stream and gives each browser a different reference", async () => {
  const ttl = 1200;
  const from = Date.now();
  const until = from + 60000;
  const view: ViewerSnapshot = { health, items: [{ id: "local", revision: 1, note: "Bring an umbrella", text: "Rain",
    followUp: { kind: "reminder", dueAt: from, until, ref: "worker-link", account: "Studio" } }],
    notices: [{ id: "local", revision: 1, ref: "worker-claim", state: "queued", from, until }] };
  const deliver = vi.fn(async (_input: Delivery, active: () => boolean) => active() ? ttl : null);
  const viewer = await startPrivateViewer({ health: async () => health, read: async () => structuredClone(view), deliver,
    exited: new Promise<never>(() => {}), subscribe: () => () => {} });
  onTestFinished(viewer.stop);
  const post = (token: string, route: string, headers = {}) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, ...headers },
  });
  async function connect() {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    const snapshot: ViewerSnapshot = await (await post(token, "inbox")).json();
    return { token, ref: snapshot.notices![0]!.ref };
  }
  const a = await connect();
  const b = await connect();
  expect(a.ref).not.toBe("worker-claim");
  expect(b.ref).not.toBe(a.ref);
  const attempt = (token: string, ref: string, extra = {}) => post(token, "notices/attempt",
    { "X-Notice": ref, "X-Permission": "denied", ...extra });
  expect((await attempt(a.token, a.ref)).ok).toBe(false);
  const stream = await post(a.token, "updates");
  expect((await attempt(a.token, b.ref)).ok).toBe(false);
  expect((await attempt(a.token, a.ref, { "X-Permission": "allow" })).ok).toBe(false);
  expect((await attempt(a.token, a.ref, { "X-Client": "custom" })).ok).toBe(false);
  const result = await attempt(a.token, a.ref);
  expect(await result.json()).toEqual({ validFor: ttl });
  expect(deliver).toHaveBeenCalledOnce();
  const [delivery, completed] = deliver.mock.calls[0]!;
  expect(delivery).toEqual({ step: "attempt", client: expect.any(String), ref: "worker-claim", permission: "denied" });
  expect(delivery.client).not.toBe(a.token);
  expect(completed()).toBe(false);
  let enter!: (valid: () => boolean) => void;
  const entered = new Promise<() => boolean>(resolve => { enter = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  deliver.mockImplementationOnce(async (_input, valid) => {
    enter(valid);
    await held;
    return valid() ? ttl : null;
  });
  const pending = post(a.token, "notices/receive", { "X-Notice": a.ref, "X-Permission": "denied" });
  const valid = await entered;
  expect(valid()).toBe(true);
  await post(a.token, "lock");
  expect(valid()).toBe(false);
  release();
  expect((await pending).status).toBe(401);
  await stream.body?.cancel();
  expect((await attempt(a.token, a.ref)).status).toBe(401);
});
