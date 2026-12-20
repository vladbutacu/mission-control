import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import type { SampleChat } from "../src/assistant/service/discussion.ts";
import { openSampleHistory, type SampleHistory } from "../src/assistant/service/sample-history.ts";
import type { Source } from "../src/assistant/service/lifecycle.ts";

const first = { text: "Which collection point?", answer: "The east entrance." };
const scope = { owner: "owner", account: "sample", generation: 1 };
const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;

async function paired(history: SampleHistory, expectFailedReset = false) {
  const dashboard = createServer((_, res) => res.writeHead(204).end()).listen(0, "127.0.0.1");
  onTestFinished(() => { dashboard.close(); dashboard.closeAllConnections(); });
  await once(dashboard, "listening");
  const address = dashboard.address();
  if (!address || typeof address === "string") throw Error("Dashboard unavailable");
  const answer = vi.fn<SampleChat>(async () => first.answer);
  let notify!: (event?: "erase" | "memory") => void;
  const read = vi.fn(async () => ({ health, items: [] }));
  const source: Source = { scope: { ...scope }, epoch: 1, state: "active" };
  const changeSource = vi.fn(async (): Promise<Source | null> => source);
  let exit!: () => void;
  const exited = new Promise<void>(resolve => { exit = resolve; });
  const viewer = await startPrivateViewer({
    health: async () => health, read, sources: async () => [source], changeSource, exited,
    subscribe(listener) { notify = listener; return () => {}; },
  }, { sampleChat: answer });
  onTestFinished(async () => {
    if (expectFailedReset) await expect(viewer.stop()).rejects.toThrow("Chat erasure failed");
    else await viewer.stop();
  });
  viewer.pairDashboard("http://127.0.0.1:" + address.port, history);
  async function connect() {
    const post = (key: string, route: string, text?: string, headers: Record<string, string> = {}) =>
      fetch(viewer.origin + "/v1/" + route, {
        method: "POST",
        headers: { Origin: viewer.origin, Authorization: "Bearer " + key, "Content-Type": "application/json", ...headers },
        ...(text && { body: JSON.stringify({ text }) }),
      });
    const admission = await post(randomBytes(32).toString("hex"), "session");
    expect(admission.status).toBe(200);
    const { token } = await admission.json();
    return {
      post: (path: string, headers = {}) => post(token, path, undefined, headers),
      view: async () => (await (await post(token, "inbox")).json()).sampleChat,
      send: (text: string) => post(token, "chat", text),
    };
  }
  return { connect, answer, notify, read, stop: viewer.stop, source, changeSource, exit };
}

async function saved() {
  const root = await mkdtemp(join(tmpdir(), "sam-conversation-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  async function launch() {
    const history = await openSampleHistory(root, scope);
    onTestFinished(() => history.close());
    return { ...await paired(history), history };
  }
  return { ...await launch(), launch, root };
}

it("restores a saved exchange in Chat and includes it in the next question", async () => {
  const history: SampleHistory = {
    chats: { read: vi.fn(), begin: vi.fn(), edit: vi.fn(), append: vi.fn(), current: vi.fn() },
    matches: () => true, beginErase: vi.fn(),
    read: async () => ({ revision: 1, turns: [first] }),
    append: vi.fn(async () => true), clear: vi.fn(async () => true), close: async () => {}, invalidate: vi.fn(),
  };
  const { connect, answer } = await paired(history);
  const tab = await connect();
  expect((await tab.view()).turns).toEqual([first]);
  expect(answer).not.toHaveBeenCalled();
  expect((await tab.send("Can you remind me which one?")).status).toBe(204);
  expect(answer.mock.calls[0]![0].turns).toEqual([first]);
  expect(history.append).toHaveBeenCalledWith(1, { text: "Can you remind me which one?", answer: first.answer }, expect.any(Function));
});

it("keeps a failed erasure closed after a later notification", async () => {
  const history: SampleHistory = {
    chats: { read: vi.fn(), begin: vi.fn(), edit: vi.fn(), append: vi.fn(), current: vi.fn() },
    matches: () => true, beginErase: vi.fn(),
    read: vi.fn(async () => ({ revision: 1, turns: [first] })),
    append: vi.fn(), clear: vi.fn(), close: vi.fn(),
    invalidate: vi.fn(async () => {}).mockRejectedValueOnce(Error("Unavailable")),
  };
  const { connect, notify } = await paired(history, true);
  const tab = await connect();
  await tab.view();
  notify("erase");
  expect((await tab.post("inbox")).status).toBe(503);
  notify("memory");
  expect((await tab.post("inbox")).status).toBe(503);
  expect(history.read).toHaveBeenCalledOnce();
});

it("refuses a confirmed purge before changing the source if history becomes read-only", async () => {
  const { connect, source, changeSource, root } = await saved();
  const tab = await connect();
  await tab.view();
  await tab.send(first.text);
  source.state = "disconnected";
  const { sources } = await (await tab.post("inbox")).json();
  const preview = await tab.post("sources/preview", { "X-Source": sources[0].ref, "X-Action": "purge" });
  expect(preview.status).toBe(200);
  const { review } = await preview.json();
  await chmod(root, 0o500);
  try {
    expect((await tab.post("sources/confirm", { "X-Review": review })).status).toBe(503);
    expect(changeSource).not.toHaveBeenCalled();
  } finally {
    await chmod(root, 0o700);
  }
});

it("honors the confirmed deletion when a lost worker reply looks like a rejection", async () => {
  const { connect, source, changeSource, history, exit, launch } = await saved();
  const tab = await connect();
  await tab.view();
  expect((await tab.send(first.text)).status).toBe(204);
  source.state = "disconnected";
  const { sources } = await (await tab.post("inbox")).json();
  const preview = await tab.post("sources/preview", { "X-Source": sources[0].ref, "X-Action": "purge" });
  const { review } = await preview.json();
  const settled = vi.fn();
  const begin = history.beginErase;
  history.beginErase = async valid => {
    const resolve = await begin(valid);
    return async decision => { await resolve(decision); settled(decision); };
  };
  changeSource.mockImplementationOnce(async () => {
    exit();
    return null;
  });
  await tab.post("sources/confirm", { "X-Review": review }).catch(() => null);
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
  expect(changeSource).toHaveBeenCalledOnce();
  const fresh = await launch();
  expect((await fresh.history.read()).turns).toEqual([]);
});

it("retains a completed conversation across a day, credential expiry, and a fresh worker", async () => {
  const { connect, answer, notify, stop, history, launch } = await saved();
  const old = await connect();
  expect(await old.view()).toEqual({ revision: 0, turns: [] });
  expect((await old.send(first.text)).status).toBe(204);
  notify();
  expect((await old.view()).turns).toEqual([first]);
  const tomorrow = Date.now() + 86400000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(tomorrow);
  onTestFinished(() => clock.mockRestore());
  expect((await old.post("inbox")).status).toBe(401);
  const reopened = await connect();
  expect((await reopened.view()).turns).toEqual([first]);
  expect(answer).toHaveBeenCalledOnce();
  await stop();
  await history.close();
  const fresh = await launch();
  const tab = await fresh.connect();
  expect(await tab.view()).toEqual({ revision: 1, turns: [first] });
  expect(fresh.answer).not.toHaveBeenCalled();
  expect((await tab.send("Repeat it please.")).status).toBe(204);
  expect(fresh.answer.mock.calls[0]![0].turns).toEqual([first]);
  expect((await fresh.history.read()).turns).toHaveLength(2);
});

it("rejects a stale tab before inference and retains only answered messages", async () => {
  const { connect, answer, history } = await saved();
  const client = await connect();
  const second = await connect();
  await client.view();
  await second.view();
  expect((await client.send(first.text)).status).toBe(204);
  expect((await second.send("Stale question")).status).toBe(409);
  expect(answer).toHaveBeenCalledOnce();
  expect((await second.view()).turns).toEqual([first]);
  answer.mockRejectedValueOnce(Error("offline"));
  expect((await second.send("Failed question")).status).toBe(503);
  expect(await history.read()).toEqual({ revision: 1, turns: [first] });
});

it.each(["erase", "memory"] as const)("removes affected history on %s and blocks late replies", async event => {
  const { connect, answer, notify, stop, history, launch } = await saved();
  const tab = await connect();
  await tab.view();
  await tab.send(first.text);
  answer.mockImplementationOnce(async () => { notify(event); return "Outdated"; });
  expect((await tab.send("Where?")).status).toBe(409);
  expect((await tab.view()).turns).toEqual([]);
  await stop();
  await history.close();
  const fresh = await launch();
  expect((await fresh.history.read()).turns).toEqual([]);
});

it("requires a fresh confirmation to clear the saved conversation", async () => {
  const { connect, history } = await saved();
  const tab = await connect();
  await tab.view();
  await tab.send(first.text);
  const preview = (revision: string) => tab.post("chat/clear/preview", { "X-Revision": revision });
  const confirm = (review: string) => tab.post("chat/clear/confirm", { "X-Review": review });
  expect((await confirm("unknown")).status).toBe(409);
  expect((await preview("0")).status).toBe(409);
  const cancel = await (await preview("1")).json();
  expect((await tab.post("chat/clear/cancel", { "X-Review": cancel.review })).status).toBe(204);
  expect((await confirm(cancel.review)).status).toBe(409);
  const stale = await (await preview("1")).json();
  const other = await connect();
  await other.view();
  expect((await other.send("Second exchange")).status).toBe(204);
  expect((await confirm(stale.review)).status).toBe(409);
  expect((await tab.view()).turns).toHaveLength(2);
  const accepted = await (await preview("2")).json();
  expect((await confirm(accepted.review)).status).toBe(204);
  expect((await confirm(accepted.review)).status).toBe(409);
  expect((await history.read()).turns).toEqual([]);
  expect((await other.view()).turns).toEqual([]);
});

it("keeps earlier messages readable without replaying superseded evidence after a correction", async () => {
  const { connect, notify, answer, stop, history, launch } = await saved();
  const tab = await connect();
  await tab.view();
  await tab.send(first.text);
  notify("memory");
  expect(await tab.view()).toMatchObject({ earlier: [first], turns: [] });
  answer.mockResolvedValueOnce("The west entrance.");
  expect((await tab.send("What is current?")).status).toBe(204);
  expect(answer.mock.calls[1]![0].turns).toEqual([]);
  await stop();
  await history.close();
  const fresh = await launch();
  const other = await fresh.connect();
  expect(await other.view()).toMatchObject({ earlier: [first], turns: [{ text: "What is current?", answer: "The west entrance." }] });
  fresh.notify("erase");
  expect((await other.view()).earlier).toBeUndefined();
  expect((await fresh.history.read()).turns).toEqual([]);
});

it("withholds saved exchanges after disconnect or profile replacement", async () => {
  const { connect, source, answer, notify } = await saved();
  const tab = await connect();
  await tab.view();
  await tab.send(first.text);
  source.state = "disconnected";
  notify();
  expect(await tab.view()).toBeUndefined();
  expect((await tab.send("Access after disconnect")).status).toBe(409);
  source.state = "active";
  source.scope.generation++;
  notify();
  expect(await tab.view()).toBeUndefined();
  expect(answer).toHaveBeenCalledOnce();
});
