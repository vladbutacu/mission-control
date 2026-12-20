import { expect, it, onTestFinished, vi } from "vitest";
import type { SampleChat } from "../src/assistant/service/discussion.ts";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const topic = { id: "pickup", revision: 1 };
const message = { text: "Which door?", topic };

async function setup(sampleChat: SampleChat) {
  const snapshot: ViewerSnapshot = { health, items: [], advisories: [{ ...topic, status: "ready" }] };
  let notify!: (event?: "erase") => void;
  const discuss = vi.fn();
  const read = vi.fn(async () => snapshot);
  const viewer = await startPrivateViewer({
    health: async () => health, read, discuss, exited: new Promise<never>(() => {}),
    subscribe(listener) { notify = listener; return () => {}; },
  }, { sampleChat });
  onTestFinished(viewer.stop);
  async function connect() {
    const post = (token: string, route: string, body?: unknown, signal?: AbortSignal) =>
      fetch(viewer.origin + "/v1/" + route, {
        method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }), ...(signal && { signal }),
      });
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    return {
      inbox: () => post(token, "inbox"),
      view: async (): Promise<ViewerSnapshot> => (await post(token, "inbox")).json(),
      send: (body: unknown, signal?: AbortSignal) => post(token, "chat", body, signal),
      lock: () => post(token, "lock"),
    };
  }
  return { ...await connect(), connect, notify, discuss, read, snapshot };
}

it("keeps sample turns private to one unlock across refreshes and topics", async () => {
  const answer = "Use the east door.\n" + "Long paragraph. ".repeat(600);
  const reply = vi.fn<SampleChat>(async () => answer);
  const { view, send, snapshot, connect, discuss } = await setup(reply);
  expect(await view()).toMatchObject({ conversation: true, sampleChat: { turns: [] } });
  expect(reply).not.toHaveBeenCalled();
  expect((await send(message)).status).toBe(204);
  const turns = [{ text: message.text, answer }];
  snapshot.advisoriesValidFor = 35000;
  expect((await view()).sampleChat).toEqual({ turns });
  expect((await (await connect()).view()).sampleChat).toEqual({ turns: [] });
  expect((await send({ text: "When?" })).status).toBe(204);
  expect(reply.mock.calls[1]![0]).toEqual({ message: { text: "When?" }, turns, snapshot });
  reply.mock.calls[1]![0].turns.length = 0;
  reply.mock.calls[1]![0].snapshot.items.push({ id: "fake", revision: 1, text: "", note: "" });
  expect(snapshot.items).toEqual([]);
  expect((await view()).sampleChat?.turns).toEqual([...turns, { text: "When?", answer }]);
  expect(discuss).not.toHaveBeenCalled();
});

it("rejects malformed, unseen and stale sample topics before inference", async () => {
  const reply = vi.fn<SampleChat>(async () => "Never");
  const { send, view, snapshot } = await setup(reply);
  expect((await send(message)).status).toBe(409);
  await view();
  expect((await send({ ...message, change: {} })).status).toBe(422);
  expect((await send({ ...message, topic: { ...topic, revision: 3 } })).status).toBe(409);
  snapshot.advisories = [];
  expect((await send(message)).status).toBe(409);
  expect(reply).not.toHaveBeenCalled();
});

it("drops sample turns after context loss and refuses non-synthetic reads", async () => {
  const reply = vi.fn<SampleChat>(async () => "East");
  const { send, view, read, inbox, snapshot } = await setup(reply);
  await view();
  expect((await send(message)).status).toBe(204);
  read.mockRejectedValueOnce(Error("offline"));
  expect((await inbox()).status).toBe(503);
  expect((await view()).sampleChat?.turns).toEqual([]);
  snapshot.health = { ...health };
  Object.assign(snapshot.health, { coverage: "personal" });
  expect((await send(message)).status).not.toBe(204);
  expect((await inbox()).status).toBe(503);
  expect(reply).toHaveBeenCalledOnce();
});

it.each(["erase", "lock", "change", "disconnect"])("aborts pending sample chat on %s", async event => {
  const reply = vi.fn<SampleChat>().mockResolvedValueOnce("East").mockImplementation(() => new Promise(() => {}));
  const { send, view, notify, lock, snapshot } = await setup(reply);
  await view();
  expect((await send(message)).status).toBe(204);
  const controller = new AbortController();
  const pending = send(message, controller.signal).then(result => result.status, () => 0);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
  expect((await send(message)).status).toBe(409);
  if (event === "lock") await lock();
  else if (event === "disconnect") controller.abort();
  else if (event === "erase") notify("erase");
  else {
    snapshot.advisories = [];
    notify();
  }
  await vi.waitFor(() => expect(reply.mock.calls[1]![1].aborted).toBe(true));
  expect(await pending).toBe(event === "lock" ? 401 : event === "disconnect" ? 0 : 409);
  if (event !== "lock") expect((await view()).sampleChat?.turns).toHaveLength(event === "disconnect" ? 1 : 0);
});

it("rejects invalid sample answers and rechecks evidence after inference", async () => {
  const reply = vi.fn<SampleChat>().mockResolvedValueOnce("  ").mockResolvedValueOnce("bad\0answer")
    .mockImplementationOnce(async () => { snapshot.advisories = []; return "East"; });
  const { send, view, snapshot } = await setup(reply);
  await view();
  expect((await send(message)).status).toBe(422);
  expect((await send(message)).status).toBe(422);
  expect((await send(message)).status).toBe(409);
  expect((await view()).sampleChat?.turns).toEqual([]);
});

it("invalidates sample history on a correction outside the visible snapshot", async () => {
  const { view, send, notify } = await setup(async () => "East");
  await view();
  expect((await send(message)).status).toBe(204);
  notify();
  expect((await view()).sampleChat?.turns).toEqual([]);
});
