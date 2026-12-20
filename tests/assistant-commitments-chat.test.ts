import { expect, it, onTestFinished, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");
const prior = { lease: { scope, epoch: 0 }, request: "Which door?", subject: "plan", citations: [] };
const change = { action: "correct" as const, requestId: "move", expectedRevision: 1, target: 1,
  assertion: fact(1, "courtyard").event.assertion };
const text = "Actually, use the courtyard. Can you remember that?";

async function setup(pause?: Promise<void>) {
  const { launch } = await fixture();
  const worker = await launch(true);
  expect((await worker.memory(fact(0, "east"))).status).toBe("ok");
  const before = await worker.suggest(prior);
  const topic = { id: before.id!, revision: before.revision! };
  const reply = vi.fn(async () => {
    await pause;
    return { lease: prior.lease, subject: prior.subject, citations: [], change };
  });
  const viewer = await startPrivateViewer(worker, { reply });
  onTestFinished(viewer.stop);
  const send = (token: string, route: string, body?: unknown) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const { token } = await (await send(viewer.issueGrant().code, "unlock")).json();
  const post = (body: unknown) => send(token, "chat", body);
  return { worker, topic, reply, post, refresh: () => send(token, "inbox"), lock: () => send(token, "lock") };
}

mac("binds ordinary input to the displayed topic without granting the supplied change", async () => {
  const { worker, topic, reply, post, refresh } = await setup();
  expect((await (await refresh()).json()).conversation).toBe(true);
  const result = await post({ text, topic });
  expect(result.status).toBe(204);
  expect(await result.text()).toBe("");
  expect(reply).toHaveBeenCalledExactlyOnceWith({ text, topic }, expect.any(AbortSignal));
  const { advisories } = await (await refresh()).json();
  expect(advisories).toMatchObject([{ request: text, subject: "plan", proposal: { action: "correct" } }]);
  expect((await worker.memory({ op: "inspect", scope, subject: "plan" }))).toMatchObject({
    revision: 1, items: [{ assertion: { value: "east" } }],
  });
});

mac("does not accept commands from Chat or discuss invented or outdated topics", async () => {
  const { topic, post, reply, refresh, worker } = await setup();
  expect((await post({ text, topic })).status).toBe(409);
  await refresh();
  for (const body of [{ text, topic, change }, { text, topic: { ...topic, scope } }, { text: " " }, { text: "x".repeat(9000) }]) {
    expect((await post(body)).status).toBe(422);
  }
  expect((await post({ text, topic: { ...topic, revision: 2 } })).status).toBe(409);
  expect(reply).not.toHaveBeenCalled();
  for (const input of [{ ...prior, subject: "another" }, { ...prior, lease: { ...prior.lease, epoch: 2 } }]) {
    await expect(worker.discuss(input, topic, () => true)).resolves.toEqual({ status: "conflict" });
  }
  await expect(worker.discuss(prior, topic, () => false)).resolves.toEqual({ status: "blocked" });
  expect((await worker.memory(fact(1, "west"))).status).toBe("ok");
  expect((await post({ text, topic })).status).toBe(409);
});

mac.each(["lock", "correction"])("drops a delayed supplied response across %s", async action => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { worker, post, topic, reply, refresh, lock } = await setup(wait);
  await refresh();
  const later = post({ text, topic });
  await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
  expect((await post({ text, topic })).status).toBe(409);
  if (action === "lock") await lock();
  else await worker.memory(fact(1, "west"));
  release();
  expect((await later).status).toBe(action === "lock" ? 401 : 409);
  expect((await worker.read()).advisories?.some(item => item.request === text)).not.toBe(true);
});
