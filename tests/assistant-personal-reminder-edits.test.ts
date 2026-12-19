import { expect, it, onTestFinished, vi } from "vitest";
import { headers, setup, tool } from "./fixtures/assistant-personal.ts";

const first = Date.parse("2027-01-03T00:15:12.345Z");
const next = Date.parse("2027-01-03T00:30:00Z");
const move = { revision: 1, text: "Revised", date: "2027-01-03", time: "00:30", timeZone: "UTC", due: next };

async function fixture() {
  const clock = vi.spyOn(Date, "now").mockReturnValue(first - 120_000);
  onTestFinished(() => { clock.mockRestore(); });
  const script: object[] = [];
  const { enter, restart, requests } = await setup(undefined, script);
  await restart("same");
  let post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  async function add(text: string, due: number) {
    script.push(tool("propose_reminder", { text, when: new Date(due).toISOString() }));
    const auth = headers((await read()).context);
    expect((await post("chat", { text }, auth)).status).toBe(204);
    const ref = (await read()).proposal.ref;
    expect((await post("personal/confirm", undefined, { ...auth, "X-Target": ref })).status).toBe(204);
  }
  await add("Original", first);
  const ref = (await read()).reminders[0].ref;
  async function target() {
    return { ...headers((await read()).context), "X-Target": ref };
  }
  return {
    add, read, ref, requests, enter, target,
    edit: async (body: object) => (await post("personal/edit-reminder", body, await target())).status,
    remove: async (body?: string) => (await post("personal/remove-reminder", body ? { body } : undefined, await target())).status,
    async at(due: number, reopen = false) {
      clock.mockReturnValue(due);
      if (reopen) await restart("same");
      post = await enter();
      return read();
    },
  };
}

it("moves just one reminder and groups its new delivery once after restart", async () => {
  const { add, edit, read, ref, at, requests, enter, target } = await fixture();
  await add("Unchanged", first);
  await add("Same destination", next);
  expect(await edit(move)).toBe(204);
  expect(await edit(move)).toBe(409);
  expect((await read()).reminders).toContainEqual({ ref, revision: 2, due: next, text: move.text, timeZone: "UTC", state: "scheduled" });
  const before = await at(first, true);
  expect(before.notices).toMatchObject([{ from: first }]);
  expect(before.notices[0].id).not.toBe(ref);
  expect(before.reminders).toMatchObject([{ text: "Unchanged", state: "due" }, { state: "scheduled" }, { state: "scheduled" }]);
  const after = await at(next);
  expect(after.notices).toMatchObject([{ from: next }]);
  expect(after.reminders.filter((row: { state: string }) => row.state === "due")).toHaveLength(2);
  const post = await enter();
  await post("inbox");
  const receipt = { ...await target(), "X-Notice": after.notices[0].ref, "X-Permission": "default" };
  for (const step of ["attempt", "receive", "present"]) {
    expect((await post("notices/" + step, undefined, receipt)).status).toBe(200);
  }
  const { reminders } = await read();
  expect(reminders).toContainEqual(expect.objectContaining({ ref, revision: 2, state: "shown" }));
  expect(reminders).toContainEqual(expect.objectContaining({ text: "Same destination", revision: 1, state: "shown" }));
  expect(requests).toHaveLength(6);
});

it("accepts just one competing edit and rejects stale cancellation or reactivation", async () => {
  const { edit, remove, read, enter, target } = await fixture();
  const other = await enter();
  await other("inbox");
  const auth = await target();
  const results = await Promise.all([edit(move), other("personal/edit-reminder", { ...move, text: "Other" }, auth).then(r => r.status)]);
  expect(results.sort()).toEqual([204, 409]);
  expect((await read()).reminders).toMatchObject([{ revision: 2, due: next }]);
  expect(await remove()).toBe(409);
  expect(await remove("1")).toBe(409);
  expect(await remove("2")).toBe(204);
  expect(await edit({ ...move, revision: 2 })).toBe(409);
  expect((await read()).reminders).toEqual([]);
});

it("preserves sub-minute precision for title changes and refuses edits once due or delivered", async () => {
  const { edit, read, ref, at, target, enter, remove } = await fixture();
  const title = { ...move, time: "13:15", timeZone: "Pacific/Auckland", due: first };
  expect(await edit({ ...title, due: first - 12_345 })).toBe(409);
  expect(await edit(title)).toBe(204);
  expect((await read()).reminders).toMatchObject([{ ref, due: first, revision: 2, text: title.text }]);
  const due = await at(first);
  expect(await edit({ ...move, revision: 2 })).toBe(409);
  const post = await enter();
  await post("inbox");
  const receipt = { ...await target(), "X-Notice": due.notices[0].ref, "X-Permission": "default" };
  for (const step of ["attempt", "receive", "present"]) {
    expect((await post("notices/" + step, undefined, receipt)).status).toBe(200);
  }
  expect(await edit({ ...move, revision: 2 })).toBe(409);
  expect((await read()).reminders[0].state).toBe("shown");
  expect(await remove("2")).toBe(204);
});

it("checks each local time and chosen offset while keeping the profile's quiet hours", async () => {
  const { edit, read, at } = await fixture();
  for (const patch of [
    { text: " " }, { text: "a".repeat(1025) }, { text: "Title\nchanged" }, { extra: true }, { revision: "1" },
    { date: "2027-02-29" }, { time: "24:00" }, { timeZone: "Not/AZone" }, { timeZone: "+00:00" },
    { due: next + 1 }, { due: next - 3_600_000 }, { time: "00:00", due: Date.parse("2027-01-03T00:00Z") },
    { date: "2027-03-14", time: "02:30", timeZone: "America/New_York", due: Date.parse("2027-03-14T07:30Z") },
  ]) expect(await edit({ ...move, ...patch })).toBe(409);
  expect((await read()).reminders).toMatchObject([{ revision: 1, due: first }]);
  const repeated = { ...move, date: "2027-11-07", time: "01:30", timeZone: "America/New_York" };
  expect(await edit({ ...repeated, due: Date.parse("2027-11-07T04:30Z") })).toBe(409);
  const later = Date.parse("2027-11-07T06:30Z");
  expect(await edit({ ...repeated, due: later })).toBe(204);
  expect((await read()).reminders).toMatchObject([{ revision: 2, due: later }]);
  const earlier = Date.parse("2027-11-07T05:30Z");
  expect(await edit({ ...repeated, revision: 2, due: earlier })).toBe(204);
  expect((await read()).reminders).toMatchObject([{ revision: 3, due: earlier }]);
  const quiet = Date.parse("2027-11-07T10:00Z");
  expect(await edit({ ...move, revision: 3, date: "2027-11-07", time: "10:00", due: quiet })).toBe(204);
  expect(await at(quiet, true)).toMatchObject({ reminders: [{ state: "quiet", due: quiet, timeZone: "UTC" }], notices: [] });
});
