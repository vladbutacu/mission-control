import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lifecycleFixture, reference } from "./helpers/assistant-lifecycle.ts";

let fixture: Awaited<ReturnType<typeof lifecycleFixture>>;
beforeEach(async () => { fixture = await lifecycleFixture(); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await fixture?.cleanup();
});

it("keeps a confirmed manual edit when an older chat confirmation arrives", async () => {
  await fixture.activate();
  const chat = fixture.open();
  const schedule = fixture.open();
  const { lifecycle: item } = await chat.read();
  expect(item).toMatchObject({ state: "active", revision: 1 });
  const before = reference(item);
  fixture.planner.mockResolvedValueOnce({ kind: "manage", target: item.id, change: { operation: "retire" } });
  const old = await chat.post({ operation: "ask", message: "Stop the review reminder" }).expect(200);
  expect(old.body).toMatchObject({ kind: "proposal", quote: { reference: before } });
  expect((await schedule.read()).lifecycle).toEqual(item);
  const next = await schedule.post({ operation: "preview", reference: before, change: { operation: "pause" } }).expect(200);
  const { confirmationId, quote } = next.body;
  const receipt = await schedule.post({ operation: "confirm", confirmationId, quote }).expect(200);
  expect(receipt.body).toMatchObject({ kind: "changed", confirmationId, item: { state: "paused", revision: 2 } });
  await chat.post({ operation: "confirm", confirmationId: old.body.confirmationId, quote: old.body.quote }).expect(409);
  expect((await fixture.open().read()).lifecycle).toEqual(receipt.body.item);
});

it("clarifies ambiguous deletion and keeps model suggestions separate from confirmation", async () => {
  await fixture.activate();
  const { read, post } = fixture.open();
  const item = (await read()).lifecycle;
  fixture.planner.mockResolvedValueOnce({ kind: "manage", change: { operation: "retire" } });
  const result = await post({ operation: "ask", message: "Delete the reminder" }).expect(200);
  expect(result.body.kind).toBe("clarify");
  fixture.planner.mockResolvedValueOnce({ kind: "manage", target: item.id, change: { operation: "retire" }, confirm: true });
  await post({ operation: "ask", message: "Retire the review reminder" }).expect(422);
  expect((await read()).lifecycle).toEqual(item);
  fixture.planner.mockResolvedValueOnce({ kind: "explain" });
  const answer = await post({ operation: "ask", reference: reference(item), message: "What made this run?" }).expect(200);
  expect(answer.body).toEqual({ kind: "explain", item });
  fixture.planner.mockResolvedValueOnce({ kind: "inventory" });
  const inventory = await post({ operation: "ask", message: "What is running?" }).expect(200);
  expect(inventory.body).toEqual({ kind: "inventory", item });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("does not hold the feedback lock for planning or accept its answer after a new revision", async () => {
  await fixture.activate();
  const { read, post } = fixture.open();
  const item = (await read()).lifecycle;
  const entered = deferred<void>();
  const output = deferred<unknown>();
  fixture.planner.mockImplementationOnce(() => { entered.resolve(); return output.promise; });
  const plan = post({ operation: "ask", message: "Change my next reminder" }).then(r => r.status);
  await entered.promise;
  try {
    const other = fixture.open();
    const { body } = await other.post({ operation: "preview", reference: reference(item), change: { operation: "retire" } }).expect(200);
    await other.post({ operation: "confirm", confirmationId: body.confirmationId, quote: body.quote }).expect(200);
  } finally {
    output.resolve({ kind: "manage", target: item.id, change: { operation: "next", time: "09:45" } });
  }
  expect(await plan).toBe(409);
  expect((await read()).lifecycle.state).toBe("retired");
});

it("uses the same authority for a time edit, a pause and an explicit restoration", async () => {
  await fixture.activate();
  const { read, post } = fixture.open();
  const edit = async (operation: string, time?: string) => {
    const before = (await read()).lifecycle;
    const change = time ? { operation, time } : { operation };
    fixture.planner.mockResolvedValueOnce({ kind: "manage", change });
    const answer = await post({ operation: "ask", reference: reference(before), message: "Edit my reminder" }).expect(200);
    const { confirmationId, quote } = answer.body;
    expect(quote.change).toEqual(change);
    expect((await read()).lifecycle).toEqual(before);
    const reply = await post({ operation: "confirm", confirmationId, quote }).expect(200);
    await post({ operation: "confirm", confirmationId, quote }).expect(409);
    expect((await fixture.open().read()).lifecycle).toEqual(reply.body.item);
    return reply.body.item;
  };
  expect(await edit("reschedule", "10:00")).toMatchObject({ state: "active", trigger: { time: "10:00" } });
  expect(await edit("pause")).toMatchObject({ state: "paused", nextRun: null });
  expect(await edit("resume")).toMatchObject({ state: "active" });
  expect(await edit("retire")).toMatchObject({ state: "retired", nextRun: null });
  expect(await edit("restore")).toMatchObject({ state: "active", revision: 6, trigger: { time: "10:00" } });
});

it("rejects altered, refused, superseded or withdrawn confirmations", async () => {
  const grant = await fixture.activate();
  const { read, post } = fixture.open();
  const ref = reference((await read()).lifecycle);
  const preview = async () => {
    const { body } = await post({ operation: "preview", reference: ref, change: { operation: "pause" } }).expect(200);
    return { operation: "confirm", confirmationId: body.confirmationId, quote: body.quote };
  };
  const proposal = await preview();
  await post({ ...proposal, quote: { ...proposal.quote, summary: "changed" } }).expect(409);
  await post({ ...proposal, operation: "cancel" }).expect(200);
  await post(proposal).expect(409);
  const another = await preview();
  const latest = await preview();
  await post(another).expect(409);
  await post({ operation: "revoke", grant }, fixture.automation + "/consent").expect(200);
  await post(latest).expect(409);
  expect((await read()).lifecycle).toMatchObject({ state: "revoked", allowed: [] });
});

it("retains manual pauses when a second planner tries to replace the reminder", async () => {
  await fixture.activate();
  const { post, read } = fixture.open();
  const ref = reference((await read()).lifecycle);
  const { body } = await post({ operation: "preview", reference: ref, change: { operation: "pause" } }).expect(200);
  await post({ operation: "confirm", quote: body.quote, confirmationId: body.confirmationId }).expect(200);
  const choice = (await read()).engineering;
  const { body: preview } = await post({ choice, message: "Start another reminder" }, fixture.automation).expect(200);
  expect(preview.consent.kind).toBe("approval_required");
  await post({ choice, preview, operation: "confirm" }, fixture.automation + "/consent").expect(409);
  expect((await read()).lifecycle.state).toBe("paused");
});

it("refuses confirmation when activation is withdrawn after preview", async () => {
  await fixture.activate();
  const { read, post } = fixture.open();
  const item = (await read()).lifecycle;
  const { body } = await post({ operation: "preview", reference: reference(item), change: { operation: "pause" } }).expect(200);
  vi.stubEnv("HARNESS_SAM_ACTIVATION", "0");
  const decision = { operation: "confirm", confirmationId: body.confirmationId, quote: body.quote };
  await post(decision).expect(409);
  expect((await read()).lifecycle).toBeUndefined();
  vi.stubEnv("HARNESS_SAM_ACTIVATION", "1");
  await post(decision).expect(409);
  expect((await read()).lifecycle).toEqual(item);
});
