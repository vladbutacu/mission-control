import { afterEach, expect, it, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const entry = {
  id: "proposal-one", revision: 3, subject: "Prepare the nursery", account: "Household", status: "ready" as const,
  request: "What do I need to do first?", nextStep: "Arrange to move the gym.", reason: "The room needs clearing.",
  proposal: {
    ref: "internal-worker-reference", action: "save" as const, subject: "Prepare the nursery",
    assertion: { kind: "commitment" as const, owner: "user" as const, status: "open" as const },
    links: [{ kind: "requires" as const, revision: 1 }],
  },
  evidence: [{
    subject: "Move the gym", revision: 1, learnedAt: 123,
    assertion: { kind: "commitment" as const, owner: "user" as const, status: "open" as const }, links: [],
  }],
};

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map(stop => stop())); });

async function fixture() {
  const read = vi.fn(async () => ({ health, items: [], advisories: [structuredClone(entry)] }));
  const review = vi.fn(async (ref: string, fresh: () => boolean) => {
    expect(ref).toBe(entry.proposal.ref);
    expect(fresh()).toBe(true);
    return { status: "saved" as const, id: entry.id, revision: 4 };
  });
  const viewer = await startPrivateViewer({
    health: async () => health, read, review, exited: new Promise<never>(() => {}), subscribe: () => () => {},
  });
  cleanup.push(viewer.stop);
  const send = (token: string, route: string, headers = {}) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, ...headers },
  });
  async function connect() {
    const { token } = await (await send(viewer.issueGrant().code, "unlock")).json();
    return (route: string, headers = {}) => send(token, route, headers);
  }
  return { connect, read, review };
}

it("offers only a session-bound review and confirms the displayed change exactly once", async () => {
  const { connect, review } = await fixture();
  const first = await connect();
  const other = await connect();
  const body = await (await first("inbox")).text();
  expect(body).toContain(entry.subject);
  expect(body).not.toContain(entry.proposal.ref);
  const ref = JSON.parse(body).advisories[0].proposal.ref;
  expect((await other("memory/preview", { "X-Memory": ref })).status).toBe(403);
  const preview = await first("memory/preview", { "X-Memory": ref });
  expect(preview.status).toBe(200);
  const result = await preview.json();
  expect(result.review).toBeTruthy();
  expect(review).not.toHaveBeenCalled();
  const headers = { "X-Review": result.review };
  expect((await other("memory/confirm", headers)).status).toBe(409);
  expect((await first("memory/confirm", headers)).status).toBe(200);
  expect((await first("memory/confirm", headers)).status).toBe(409);
  expect(review).toHaveBeenCalledOnce();
});

it("rejects a stale citation, a replacement before confirmation and a cancelled preview", async () => {
  const { connect, read, review } = await fixture();
  const send = await connect();
  const refs = async () => (await (await send("inbox")).json()).advisories[0].proposal.ref;
  const ref = await refs();
  expect(await refs()).toBe(ref);
  const headers = { "X-Memory": ref };
  const changed = structuredClone(entry);
  changed.evidence[0]!.revision++;
  read.mockResolvedValueOnce({ health, items: [], advisories: [changed] });
  expect((await send("memory/preview", headers)).status).toBe(409);
  const ready = async () => ({ "X-Review": (await (await send("memory/preview", headers)).json()).review });
  const cancelled = await ready();
  expect((await send("memory/cancel", cancelled)).status).toBe(204);
  expect((await send("memory/confirm", cancelled)).status).toBe(409);
  const replaced = await ready();
  read.mockResolvedValueOnce({ health, items: [], advisories: [changed] });
  expect(await refs()).not.toBe(ref);
  expect((await send("memory/confirm", replaced)).status).toBe(409);
  expect(review).not.toHaveBeenCalled();
});

it("accepts no browser-supplied change and reports no success for a mismatched receipt", async () => {
  const { connect, review } = await fixture();
  const send = await connect();
  const ref = (await (await send("inbox")).json()).advisories[0].proposal.ref;
  const headers = { "X-Memory": ref };
  expect((await send("memory/preview", { ...headers, "X-Action": "forget" })).status).toBe(422);
  expect((await send("memory/preview", { "X-Memory": entry.proposal.ref })).status).toBe(403);
  const preview = await (await send("memory/preview", headers)).json();
  const approval = { "X-Review": preview.review };
  expect((await send("memory/confirm", { ...approval, ...headers })).status).toBe(422);
  expect(review).not.toHaveBeenCalled();
  review.mockResolvedValueOnce({ id: "another", revision: 5, status: "saved" });
  expect((await send("memory/confirm", approval)).status).toBe(503);
  expect((await send("memory/confirm", approval)).status).toBe(409);
  expect(review).toHaveBeenCalledOnce();
});

it("resolves only the current question against an active account selected in this session", async () => {
  const pending = { id: "asked-once", status: "clarify" as const };
  const scope = { owner: "owner", generation: 1, account: "Household" };
  const active = { scope, epoch: 5, state: "active" as const };
  const other = { ...active, scope: { ...scope, account: "Studio" } };
  const clarify = vi.fn(async (_id: string, lease: { scope: typeof scope }) => lease.scope.account === "Studio"
    ? { status: "conflict" as const } : { status: entry.status, id: entry.id, revision: entry.revision });
  const viewer = await startPrivateViewer({
    health: async () => health, read: async () => ({ health, items: [], advisories: [pending] }),
    sources: async () => [active, { ...active, epoch: 3, state: "paused" }, other], clarify,
    exited: new Promise<never>(() => {}), subscribe: () => () => {},
  });
  cleanup.push(viewer.stop);
  const post = (token: string, route: string, headers = {}) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, ...headers },
  });
  const unlock = async () => (await (await post(viewer.issueGrant().code, "unlock")).json()).token;
  const token = await unlock();
  const { sources, advisories } = await (await post(token, "inbox")).json();
  expect(advisories).toEqual([pending]);
  const answer = { "X-Source": sources[0].ref, "X-Question": pending.id };
  const pick = (headers = answer) => post(token, "memory/clarify", headers);
  expect((await post(await unlock(), "memory/clarify", answer)).status).toBe(403);
  expect((await pick({ ...answer, "X-Source": sources[1].ref })).status).toBe(403);
  expect((await pick({ ...answer, "X-Question": "previous" })).status).toBe(409);
  expect(clarify).not.toHaveBeenCalled();
  expect((await pick({ ...answer, "X-Source": sources[2].ref })).status).toBe(409);
  expect(clarify).toHaveBeenCalledExactlyOnceWith(pending.id, { scope: other.scope, epoch: 5 }, expect.any(Function));
  clarify.mockClear();
  const resolved = await pick();
  expect(resolved.status).toBe(200);
  expect(await resolved.json()).toEqual({ status: "located", id: entry.id, revision: entry.revision });
  expect(clarify).toHaveBeenCalledExactlyOnceWith(pending.id, { scope, epoch: 5 }, expect.any(Function));
  expect((await pick()).status).toBe(409);
});
