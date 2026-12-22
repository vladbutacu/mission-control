import { expect, it, onTestFinished, vi } from "vitest";
import { controlRoutine, editRoutine, inventory, planRoutine, runReviews, saveRoutine } from "../src/assistant/personal/routines.ts";
import type { PersonalSpace } from "../src/assistant/personal/store.ts";
import { headers, setup, tool } from "./fixtures/assistant-personal.ts";

const start = Date.parse("2027-01-03T11:00:00Z");
const minute = 60_000;

async function fixture() {
  const script = [tool("propose_recurring_check", { operation: "review-private-inbox", minutes: "60" })];
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  onTestFinished(() => { clock.mockRestore(); });
  const { enter, restart } = await setup(undefined, script);
  await restart("same");
  let post = await enter();
  async function read(restarting = false) {
    const response = restarting ? await vi.waitUntil(async () => {
      const result = await post("inbox");
      return result.status === 503 ? undefined : result;
    }, { message: "Inbox remained unavailable after restart" }) : await post("inbox");
    expect(response.status).toBe(200);
    return (await response.json()).personal;
  }
  const row = async () => (await read()).routines[0];
  const act = async (op: string, ref: string, body?: object) => (await post("personal/" + op, body,
    { ...headers((await read()).context), "X-Target": ref })).status;
  async function propose() {
    await post("chat", { text: "Check my open items" }, headers((await read()).context));
    return (await read()).proposal;
  }
  expect(await act("confirm", (await propose()).ref)).toBe(204);
  return {
    act, row, read, script, propose, enter,
    async at(now: number) {
      clock.mockReturnValue(now);
      await restart("same");
      post = await enter();
      return (await read(true)).routines[0];
    },
  };
}

it("edits a paused check without renewing or resuming it, preserving the last real run across restart", async () => {
  const { act, row, at } = await fixture();
  const when = start + 60 * minute + 1200;
  const first = await at(when);
  expect(await act("pause", first.ref)).toBe(204);
  const paused = await row();
  const change = { minutes: 25, previousNext: null, next: null };
  expect(await act("edit-routine", paused.ref, change)).toBe(204);
  expect(await act("edit-routine", paused.ref, change)).toBe(409);
  const saved = await at(when + minute);
  expect(saved).toMatchObject({ state: "paused", minutes: 25, next: null, expires: first.expires, lastRun: when });
  expect(saved.history.slice(1)).toEqual(paused.history);
  expect(await act("resume", saved.ref)).toBe(204);
  expect((await row()).next).toBe(when + 26 * minute);
});

it("validates the confirmed cadence and commits only one competing change", async () => {
  const { act, row, enter, read, at } = await fixture();
  const first = await at(start + 35 * minute);
  const change = { minutes: 25, previousNext: first.next, next: start + 50 * minute };
  for (const patch of [{ minutes: 4 }, { minutes: 1441 }, { minutes: 6.5 }, { minutes: "25" },
    { operation: "run" }, { grant: {} }, { previousNext: null }, { next: null }, { next: change.next + 1 }]) {
    expect(await act("edit-routine", first.ref, { ...change, ...patch })).toBe(409);
  }
  const other = await enter();
  await other("inbox");
  const auth = { ...headers((await read()).context), "X-Target": first.ref };
  const outcomes = await Promise.all([act("edit-routine", first.ref, change),
    other("personal/edit-routine", change, auth).then(r => r.status)]);
  expect(outcomes.sort()).toEqual([204, 409]);
  expect((await row()).next).toBe(change.next);
  const after = await at(change.next);
  expect(after).toMatchObject({ lastRun: change.next, next: start + 75 * minute, expires: first.expires });
  expect((await at(first.next)).history).toEqual(after.history);
});

it("keeps the original approval and paused state for a conversational edit and requires explicit renewal", async () => {
  const { act, row, at, script, propose, read } = await fixture();
  const original = await row();
  const expired = await at(original.expires + 1);
  script.push(tool("propose_recurring_check", { operation: "review-private-inbox", minutes: "30", replace: expired.ref }));
  const proposal = await propose();
  expect(proposal).toMatchObject({ next: null, expires: original.expires, prior: { state: "paused", next: null } });
  expect(proposal.renew).toBeUndefined();
  expect(await act("confirm", proposal.ref)).toBe(204);
  const edited = await row();
  expect(edited).toMatchObject({ state: "paused", next: null, renewal: true, minutes: 30, expires: original.expires });
  expect(await act("resume", edited.ref)).toBe(409);
  expect(await act("renew", edited.ref)).toBe(204);
  expect((await read()).proposal).toMatchObject({ renew: true, minutes: 30 });
});

it("rejects a due or stale save and preserves all consumed runs through repeated interval edits", () => {
  const space: PersonalSpace = { grants: [], records: [] };
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  onTestFinished(() => { clock.mockRestore(); });
  expect(saveRoutine(space, planRoutine(5), start)).toBe(true);
  const original = inventory(space, start)[0]!;
  const due = original.next!;
  const stale = { minutes: 10, previousNext: due, next: start + 10 * minute };
  expect(editRoutine(space, original.ref, stale, due)).toBe(false);
  runReviews(space, due, 1);
  expect(editRoutine(space, original.ref, stale, due)).toBe(false);
  let current = inventory(space, due)[0]!;
  for (let count = 1; count < 60; count++) {
    const now = current.next! - current.minutes * minute;
    const minutes = count % 2 ? 10 : 5;
    const next = now + minutes * minute;
    expect(editRoutine(space, current.ref, { minutes, previousNext: current.next, next }, now)).toBe(true);
    runReviews(space, next, 1);
    current = inventory(space, next)[0]!;
    expect(current.lastRun).toBe(next);
  }
  expect(current).toMatchObject({ state: "paused", next: null, renewal: true, expires: original.expires });
  const now = current.lastRun!;
  expect(editRoutine(space, current.ref, { minutes: 20, previousNext: null, next: null }, now)).toBe(true);
  const paused = inventory(space, now)[0]!;
  expect(paused.renewal).toBe(true);
  expect(controlRoutine(space, paused.ref, "resume", now)).toBe(false);
  expect(paused.history.filter(item => item.description.includes("in Inbox"))).toHaveLength(60);
});

it("keeps a paused check resumable when the proposed interval exceeds its remaining approval", () => {
  const space: PersonalSpace = { grants: [], records: [] };
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  onTestFinished(() => { clock.mockRestore(); });
  const draft = planRoutine(15);
  expect(saveRoutine(space, draft, start)).toBe(true);
  expect(controlRoutine(space, inventory(space, start)[0]!.ref, "pause", start)).toBe(true);
  const now = draft.expires - 45 * minute;
  clock.mockReturnValue(now);
  const row = inventory(space, now)[0]!;
  expect(editRoutine(space, row.ref, { minutes: 60, next: null, previousNext: null }, now)).toBe(false);
  expect(() => planRoutine(60, row)).toThrow();
  expect(inventory(space, now)[0]).toEqual(row);
  expect(controlRoutine(space, row.ref, "resume", now)).toBe(true);
  expect(inventory(space, now)[0]?.next).toBe(now + 15 * minute);
});

it("renames a check without moving its next run or replacing approval", async () => {
  const { act, row, at } = await fixture();
  const first = await row();
  const edit = { text: "Morning sweep", minutes: first.minutes, previousNext: first.next, next: first.next };
  expect(await act("edit-routine", first.ref, edit)).toBe(204);
  expect(await act("edit-routine", first.ref, { ...edit, text: "Stale" })).toBe(409);
  const saved = await at(start + minute);
  expect(saved).toMatchObject({ text: edit.text, next: first.next, expires: first.expires, minutes: first.minutes });
  expect(saved.history.slice(1)).toEqual(first.history);
});

it("validates titles and changes the title and interval together", async () => {
  const { act, row } = await fixture();
  const first = await row();
  const change = { minutes: 25, previousNext: first.next, next: start + 25 * minute };
  for (const text of [null, 4, " ", "a\nb", "a".repeat(1025)]) {
    expect(await act("edit-routine", first.ref, { ...change, text })).toBe(409);
  }
  const text = "朝の確認".repeat(40);
  expect(await act("edit-routine", first.ref, { ...change, text })).toBe(204);
  expect(await row()).toMatchObject({ text, minutes: 25, next: change.next, expires: first.expires });
});

it("confirms a conversational rename and keeps it across interval changes and renewal", async () => {
  const { act, row, at, script, propose, read } = await fixture();
  const first = await row();
  const text = "Café du matin";
  const operation = "review-private-inbox";
  script.push(tool("propose_recurring_check", { operation, replace: first.ref, title: text, minutes: "60" }));
  const rename = await propose();
  expect(rename).toMatchObject({ text, next: first.next, prior: { text: first.text } });
  expect((await row()).text).toBe(first.text);
  expect(await act("confirm", rename.ref)).toBe(204);
  const renamed = await row();
  expect(renamed).toMatchObject({ text, next: first.next });
  script.push(tool("propose_recurring_check", { operation, replace: renamed.ref, minutes: "30" }));
  expect(await act("confirm", (await propose()).ref)).toBe(204);
  const expired = await at(first.expires + 1);
  expect(expired).toMatchObject({ text, minutes: 30, renewal: true });
  expect(await act("renew", expired.ref)).toBe(204);
  expect(await act("confirm", (await read()).proposal.ref)).toBe(204);
  expect(await row()).toMatchObject({ text, minutes: 30, state: "active" });
});
