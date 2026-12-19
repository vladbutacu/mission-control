import { expect, it, onTestFinished } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import { combinedReader, morning, minute, observationBatch, proposed, visit } from "./helpers/assistant-observations.ts";

const mac = it.runIf(process.platform === "darwin");

mac("combines unannotated observations while closed and retains one review after restart", async () => {
  const { worker, sync, mail, calendar, launch } = await combinedReader();
  await sync(calendar);
  await sync(mail);
  expect((await worker.read()).items).toEqual([]);
  expect(await worker.correlate(proposed)).toBe(true);
  const items = (await worker.read()).items;
  expect(items).toMatchObject([{ title: proposed.title, note: proposed.reason, decision: {
    draft: proposed.draft, mail: { revision: "3" }, event: { revision: "confirmed", title: "Eye exam" },
  } }]);
  await sync(calendar);
  await sync(mail);
  await worker.correlate(proposed);
  await worker.stop();
  expect((await (await launch()).read()).items).toEqual(items);
});

async function offer() {
  const state = await combinedReader();
  await state.sync(state.mail);
  await state.sync(state.calendar);
  expect(await state.worker.correlate(proposed)).toBe(true);
  const [row] = (await state.worker.read()).items;
  async function cancel() {
    const time = morning + minute;
    expect(await state.worker.advanceClock(time)).toBe(true);
    await state.sync(observationBatch("primary",
      [{ ...visit, observed: new Date(time).toISOString(), change: "delete", revision: "cancelled", payload: null }], 2, time));
  }
  return { ...state, row: row!, cancel };
}

mac("discusses one decision privately, then drops the answer and stale topic on cancellation", async () => {
  const { worker, row, cancel } = await offer();
  const answer = "Your appointment already occupies the first half hour.";
  const viewer = await startPrivateViewer(worker, { reply: async () => ({ answer }) });
  onTestFinished(viewer.stop);
  const send = (token: string, route: string, body?: unknown) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const session = async () => (await (await send(viewer.issueGrant().code, "unlock")).json()).token;
  const token = await session();
  const topic = { id: row.id, revision: row.revision };
  const entry = { text: "Why Friday?", topic };
  expect((await send(token, "inbox")).status).toBe(200);
  expect((await send(token, "chat", entry)).status).toBe(204);
  expect((await (await send(token, "inbox")).json()).discussion).toEqual({ ...entry, answer });
  expect((await (await send(await session(), "inbox")).json()).discussion).toBeUndefined();
  await cancel();
  expect((await send(token, "chat", entry)).status).toBe(409);
  expect(await (await send(token, "inbox")).text()).not.toContain(answer);
});

mac("withdraws cancellation across restarts and refuses both stale and unconfirmed choices", async () => {
  const { worker, row, cancel, launch } = await offer();
  const choice = { action: "rate", ref: row.decision!.ref, requestId: "check" } as const;
  expect(await worker.chooseDecision(choice, () => false)).toBe(false);
  let asked = 0;
  expect(await worker.chooseDecision(choice, () => ++asked === 1)).toBe(false);
  expect(asked).toBe(2);
  expect((await worker.read()).items).toEqual([row]);
  expect(await worker.correlate(choice as never)).toBe(false);
  await cancel();
  expect(await worker.chooseDecision(choice, () => true)).toBe(false);
  await worker.stop();
  const other = await launch(false, morning + minute);
  const reopened = await other.read();
  expect(reopened).toMatchObject({ items: [], history: [{ state: "withdrawn", reason: "Event cancelled" }] });
  expect(JSON.stringify(reopened)).not.toContain(proposed.draft.body);
  expect(await other.chooseDecision(choice, () => true)).toBe(false);
});

mac("withholds an old preview at two missed polls and after recovery", async () => {
  const { worker, row, sync } = await offer();
  const boundary = morning + minute * 10;
  expect(await worker.advanceClock(boundary - 1)).toBe(true);
  await sync(observationBatch("mailbox", [], 2, boundary - 1));
  expect((await worker.read()).items).toHaveLength(1);
  expect(await worker.advanceClock(boundary)).toBe(true);
  const stale = await worker.read();
  expect(stale.items).toHaveLength(0);
  expect(stale.health.mode).toBe("blocked");
  expect(stale.coverage).toMatchObject([{ gap: false }, { gap: true }]);
  const choice = { action: "reject", ref: row.decision!.ref, requestId: "old" } as const;
  expect(await worker.chooseDecision(choice, () => true)).toBe(false);
  await sync(observationBatch("primary", [], 2, boundary));
  const live = await worker.read();
  expect(live.health.mode).toBe("ready");
  expect(live.items).toMatchObject([{ id: row.id }]);
  expect(live.items[0]!.revision).toBeGreaterThan(row.revision);
  expect(await worker.chooseDecision(choice, () => true)).toBe(false);
});

mac("preserves private edits, refuses stale ratings and deduplicates confirmed feedback", async () => {
  const { worker, row, launch } = await offer();
  const edit = { action: "edit", body: "Can you call?\nThanks.", ref: row.decision!.ref, requestId: "revise" } as const;
  expect(await worker.chooseDecision(edit, () => true)).toBe(true);
  expect(await worker.chooseDecision(edit, () => true)).toBe(true);
  expect(await worker.chooseDecision({ ...edit, body: "Another answer" }, () => true)).toBe(false);
  await worker.correlate(proposed);
  const [revision] = (await worker.read()).items;
  expect(revision).toMatchObject({ id: row.id, revision: row.revision + 1, decision: { draft: { body: edit.body } } });
  expect(await worker.chooseDecision({ action: "rate", requestId: "first", ref: edit.ref }, () => true)).toBe(false);
  const choice = { action: "rate", requestId: "rating", ref: revision!.decision!.ref } as const;
  expect(await worker.chooseDecision(choice, () => true)).toBe(true);
  await worker.stop();
  const recovered = await launch();
  expect(await recovered.chooseDecision(choice, () => true)).toBe(true);
  expect(await recovered.chooseDecision({ ...choice, action: "reject" }, () => true)).toBe(false);
  expect(await recovered.read()).toMatchObject({ items: [], history: [{ state: "rated" }] });
});
