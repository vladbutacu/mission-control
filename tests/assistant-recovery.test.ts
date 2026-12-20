import { randomBytes } from "node:crypto";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { expect, it } from "vitest";
import { combinedReader, morning, minute, observationBatch, proposed } from "./helpers/assistant-observations.ts";

const mac = it.runIf(process.platform === "darwin");

async function catchUp(worker: Awaited<ReturnType<typeof startAdvisoryService>>, at: number) {
  for (const resource of ["mailbox", "primary"] as const) {
    const delta = observationBatch(resource, [], 2, at);
    expect(await worker.syncGoogle(delta, AbortSignal.timeout(3000))).toMatchObject({ state: "complete" });
    if (resource === "mailbox") expect((await worker.read()).items).toEqual([]);
  }
}

mac("rejects a stale lease after worker death and recovers one review after both sources catch up", async () => {
  const { worker, sync, mail, calendar, launch } = await combinedReader();
  await sync(mail);
  await sync(calendar);
  process.kill(worker.pid, "SIGKILL");
  await worker.exited;

  const wake = morning + 30 * minute;
  const resumed = await launch(false, wake);
  expect(resumed.pid).not.toBe(worker.pid);
  expect(await resumed.read()).toMatchObject({ items: [], health: { mode: "blocked" } });
  await catchUp(resumed, wake);
  expect(await resumed.correlate({ ...proposed, lease: { ...proposed.lease, epoch: 1 } })).toBe(false);
  expect((await resumed.read()).items).toEqual([]);
  expect(await resumed.correlate(proposed)).toBe(true);
  expect((await resumed.read()).items).toHaveLength(1);
});

async function importantReview() {
  const state = await combinedReader();
  await state.sync(state.mail);
  await state.sync(state.calendar);
  expect(await state.worker.correlate({ ...proposed, priority: "important" })).toBe(true);
  const { items } = await state.worker.read();
  expect(items).toHaveLength(1);
  return { ...state, row: items[0]!, ref: items[0]!.decision!.ref };
}

mac("replays a deferred vote once after losing the response and catches up on the next boot", async () => {
  const { worker, launch, row, ref } = await importantReview();
  const vote = { action: "defer", requestId: "later", ref } as const;
  let interrupted = false;
  const unsubscribe = worker.subscribe(() => {
    unsubscribe();
    interrupted = true;
    process.kill(worker.pid, "SIGKILL");
    throw Error("Response lost after commit");
  });
  expect(await worker.chooseDecision(vote, () => true)).toBe(false);
  expect(interrupted).toBe(true);
  await worker.exited;

  const resumed = await launch(false, morning + minute);
  const deferred = { items: [], history: [{ state: "deferred", id: row.id }] };
  expect(await resumed.read()).toMatchObject(deferred);
  expect(await resumed.chooseDecision(vote, () => true)).toBe(true);
  expect(await resumed.chooseDecision({ ...vote, action: "reject" }, () => true)).toBe(false);
  expect(await resumed.read()).toMatchObject(deferred);
  await resumed.stop();

  const boot = morning + 61 * minute;
  const restarted = await launch(false, boot);
  expect(await restarted.read()).toMatchObject({ ...deferred, health: { mode: "blocked" } });
  await catchUp(restarted, boot);
  const recovered = await restarted.read();
  expect(recovered).toMatchObject({ history: deferred.history, items: [{ id: row.id, decision: { priority: "important" } }] });
  expect(recovered.items[0]!.decision!.ref).not.toBe(ref);
  expect(recovered.notices ?? []).toEqual([]);
});

mac("keeps an important decision advisory after restart and refuses effect and fallback requests", async () => {
  const { worker, launch, row, ref } = await importantReview();
  await worker.stop();
  const resumed = await launch();
  for (const action of ["send", "alert", "secondOpinion"]) {
    const choice = { action, requestId: "unapproved", ref };
    expect(await resumed.chooseDecision(choice as never, () => true)).toBe(false);
  }
  const snapshot = await resumed.read();
  expect(snapshot.items).toEqual([row]);
  expect(snapshot.notices ?? []).toEqual([]);
  expect(snapshot.history ?? []).toEqual([]);
});

mac("requires explicit enablement and the original enrollment key before resuming encrypted work", async () => {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  expect(await worker.memory(fact(0, "west"))).toMatchObject({ status: "ok", revision: 1 });
  await worker.stop();
  for (const enabled of [undefined, false]) {
    await expect(startAdvisoryService({ ...options, enabled } as never)).rejects.toThrow("locked");
  }
  for (const key of [Buffer.alloc(0), randomBytes(32)]) {
    await expect(startAdvisoryService({ ...options, enrollments: [{ scope, key }] })).rejects.toThrow("locked");
  }
  expect(await (await launch()).memory(fact(1, "north"))).toMatchObject({ status: "ok", revision: 2 });
});

mac("withholds the combined review through a provider timeout, repeated cursor and invalid page until retry", async () => {
  const { worker, row, launch } = await importantReview();
  const delta = observationBatch("mailbox", [], 2);
  const page = delta.pages[0]!;
  const cursor = "a".repeat(64);
  const more = { ...page, result: { state: "more" as const, items: [], nextPage: cursor } };
  const invalid = { ...page.result, version: 99 };
  const faults = [
    { pages: [{ ...page, delayMs: 2000 }], reason: "retry" },
    { pages: [more, { ...more, page: cursor }], reason: "invalid" },
    { pages: [{ ...page, result: invalid }], reason: "invalid" },
    { pages: [{ ...page, result: { state: "blocked", reason: "unsupported" } }], reason: "unsupported" },
  ] satisfies { pages: typeof delta.pages; reason: string }[];
  for (const { pages, reason } of faults) {
    expect(await worker.syncGoogle({ ...delta, pages }, AbortSignal.timeout(3000))).toMatchObject({ state: "blocked", reason });
    expect(await worker.read()).toMatchObject({ items: [], health: { mode: "blocked" },
      coverage: [{ gap: true, count: 1 }, { gap: false, count: 1 }] });
  }
  await worker.stop();
  const resumed = await launch();
  expect((await resumed.read()).items).toEqual([]);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await resumed.syncGoogle(delta, AbortSignal.timeout(3000))).toMatchObject({ state: "complete", count: 1 });
    expect(await resumed.read()).toMatchObject({ items: [{ id: row.id }], health: { mode: "ready" } });
  }
});

mac("preserves Retry-After across worker death without showing an outdated combined decision", async () => {
  const { worker, launch } = await importantReview();
  const delta = observationBatch("mailbox", [], 2);
  const result = { state: "blocked", reason: "retry", retryAfterMs: 60000 } as const;
  const throttled = { ...delta, pages: [{ ...delta.pages[0]!, result }] };
  const firstStart = Date.now();
  const first = await worker.syncGoogle(throttled, AbortSignal.timeout(3000));
  const firstEnd = Date.now();
  expect(first).toEqual(result);
  const blocked = await worker.read();
  expect(blocked).toMatchObject({ health: { mode: "blocked" }, items: [] });
  expect(blocked.notices ?? []).toEqual([]);
  process.kill(worker.pid, "SIGKILL");
  await worker.exited;
  const resumed = await launch();
  const retryStart = Date.now();
  const retry = await resumed.syncGoogle(delta, AbortSignal.timeout(3000));
  const retryEnd = Date.now();
  expect(retry).toMatchObject({ state: "blocked", reason: "retry" });
  if (retry.state === "blocked") {
    expect(retry.retryAfterMs).toBeGreaterThan(0);
    expect(retry.retryAfterMs).toBeLessThanOrEqual(result.retryAfterMs);
    expect(retry.retryAfterMs).toBeGreaterThanOrEqual(result.retryAfterMs - (retryEnd - firstStart));
    expect(retry.retryAfterMs).toBeLessThanOrEqual(result.retryAfterMs - (retryStart - firstEnd));
  }
  const restarted = await resumed.read();
  expect(restarted).toMatchObject({ health: { mode: "blocked" }, items: [] });
  expect(restarted.notices ?? []).toEqual([]);
});
