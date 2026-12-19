import { expect, it, onTestFinished, vi } from "vitest";
import { headers, settings, setup, tool } from "./fixtures/assistant-personal.ts";

it("saves only a confirmed fact, corrects it across restarts and forgets it without erasing the conversation", async () => {
  const script = [tool("propose_memory", { kind: "fact", text: "Studio entrance is Gate B" })];
  const { enter, restart, requests } = await setup(undefined, script);
  await restart("same");
  const post = await enter();
  const context = headers((await (await post("inbox")).json()).personal.context);
  expect((await post("chat", { text: "Remember the studio entrance is Gate B" }, context)).status).toBe(204);
  const review = (await (await post("inbox")).json()).personal;
  expect(review.proposal).toMatchObject({ kind: "fact", text: "Studio entrance is Gate B" });
  expect(review.records).toEqual([]);
  const confirm = { ...context, "X-Target": review.proposal.ref };
  const stranger = await enter();
  await stranger("inbox");
  expect((await stranger("personal/confirm", undefined, confirm)).status).toBe(409);
  expect((await post("personal/confirm", undefined, confirm)).status).toBe(204);
  expect((await post("personal/confirm", undefined, confirm)).status).toBe(409);
  await restart("same");
  const fresh = await enter();
  const { personal } = await (await fresh("inbox")).json();
  expect(personal.records).toMatchObject([{ origin: "chat", text: "Studio entrance is Gate B" }]);
  const auth = headers(personal.context);
  const target = { ...auth, "X-Target": personal.records[0].ref };
  expect((await fresh("personal/correct", { body: "Studio entrance is Gate C" }, target)).status).toBe(204);
  const corrected = await (await fresh("inbox")).json();
  expect(corrected.chat.earlier[0].text).toContain("Gate B");
  script.push(tool("read_memory", {}));
  expect((await fresh("chat", { text: "Which gate?" }, auth)).status).toBe(204);
  expect(JSON.stringify(requests.at(-2))).not.toContain("Gate C");
  expect(JSON.stringify(requests.at(-1))).toContain("Gate C");
  expect(JSON.stringify(requests.at(-1))).not.toContain("Gate B");
  expect((await fresh("personal/forget", undefined, target)).status).toBe(409);
  const ref = corrected.personal.records[0].ref;
  expect((await fresh("personal/forget", undefined, { ...auth, "X-Target": ref })).status).toBe(204);
  const cleared = await (await fresh("inbox")).json();
  expect(cleared.personal.records).toEqual([]);
  expect(cleared.chat.earlier).toHaveLength(2);
  expect((await fresh("chat", { text: "What do you recall?" }, auth)).status).toBe(204);
  expect(JSON.stringify(requests.at(-1))).not.toMatch(/Gate [BC]/);
});

it("completes follow-ups and removes their private context when access is withdrawn", async () => {
  const { enter, connect, share, accountPath, api, origin } = await settings([
    tool("propose_memory", { kind: "follow-up", text: "Check the room" }),
  ]);
  const id = await connect("gmail");
  await share(id);
  const post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const auth = headers((await read()).context);
  await post("chat", { text: "Keep track of checking the room" }, auth);
  const review = (await read()).proposal;
  expect((await post("personal/confirm", undefined, { ...auth, "X-Target": review.ref })).status).toBe(204);
  const saved = (await read()).records[0];
  expect((await post("personal/complete", undefined, { ...auth, "X-Target": saved.ref })).status).toBe(204);
  expect((await read()).records[0].completed).toBeTypeOf("number");
  await api.patch(accountPath(id)).set(origin).send({ share: false }).expect(204);
  await share(id);
  expect((await (await (await enter())("inbox")).json()).personal.records).toEqual([]);
});

it("keeps revoked turns readable but excludes them from inference after sharing the same account again", async () => {
  const { connect, enter, share, accountPath, api, origin, requests } = await settings();
  const id = await connect("gmail");
  await share(id);
  const post = await enter();
  const auth = headers((await (await post("inbox")).json()).personal.context);
  expect((await post("chat", { text: "Our old meeting was in the library" }, auth)).status).toBe(204);
  await api.patch(accountPath(id)).set(origin).send({ share: false }).expect(204);
  await share(id);
  const next = await enter();
  const view = await (await next("inbox")).json();
  expect((await next("chat", { text: "Where is the new meeting?" }, headers(view.personal.context))).status).toBe(204);
  expect(JSON.stringify(requests.at(-1))).not.toContain("library");
  expect(view.chat.turns).toMatchObject([{ text: "Our old meeting was in the library", answer: "Hello from here." }]);
});

it("binds a conversational reminder to the confirmed time, one visible viewer and its delivery window", async () => {
  const due = Date.UTC(2027, 0, 3, 0, 15);
  const clock = vi.spyOn(Date, "now").mockReturnValue(due - 60_000);
  onTestFinished(() => { clock.mockRestore(); });
  const { enter } = await setup(undefined, [
    tool("propose_reminder", { text: "Collect the parcel", when: new Date(due).toISOString() }),
  ]);
  let post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const auth = headers((await read()).context);
  await post("chat", { text: "Remind me to collect the parcel in one minute" }, auth);
  const review = await read();
  expect(review.proposal).toMatchObject({ kind: "reminder", due, quiet: false, text: "Collect the parcel" });
  expect(review.reminders).toEqual([]);
  expect((await post("personal/confirm", undefined, { ...auth, "X-Target": review.proposal.ref })).status).toBe(204);
  const saved = await read();
  expect(saved.reminders).toMatchObject([{ due, state: "scheduled" }]);
  expect(saved.notices).toEqual([]);
  clock.mockReturnValue(due);
  expect((await post("inbox")).status).toBe(401);
  post = await enter();
  const notice = (await read()).notices[0];
  const second = await enter();
  await second("inbox");
  const receipt = { ...auth, "X-Notice": notice.ref, "X-Permission": "default" };
  expect((await post("notices/attempt", undefined, receipt)).status).toBe(200);
  expect((await second("notices/attempt", undefined, receipt)).status).toBe(409);
  expect((await second("notices/receive", undefined, receipt)).status).toBe(409);
  for (const step of ["receive", "present", "acknowledge"]) {
    expect((await post("notices/" + step, undefined, receipt)).status).toBe(200);
  }
  expect((await read()).reminders[0].state).toBe("acknowledged");
  expect((await post("personal/remove-reminder", undefined, { ...auth, "X-Target": saved.reminders[0].ref })).status).toBe(204);
  expect((await read()).reminders).toEqual([]);
});

it("retains missed reminders without replay after late wake and groups only current items at local 08:30", async () => {
  const { agenda, saveReminder, settleReminders } = await import("../src/assistant/personal/reminders.ts");
  const due = Date.parse("2027-01-03T07:45:00+05:30");
  const space = { grants: [], records: [] };
  const proposal = { ref: "one", text: "Check in", kind: "reminder" as const, due, quiet: true };
  expect(saveReminder(space, proposal, due - 1000)).toBe(true);
  const zone = "Asia/Kolkata";
  expect(agenda(space, [], zone, due)).toMatchObject({ reminders: [{ state: "quiet" }], notices: [] });
  const after = Date.parse("2027-01-03T08:31:00+05:30");
  const item = { title: "One", ref: "current", at: due, detail: "Read this", source: { provider: "Gmail" as const, account: "test" } };
  settleReminders(space, after);
  const fresh = agenda(space, [item, { ...item, at: after, ref: "next" }], zone, after);
  expect(fresh).toMatchObject({ reminders: [{ state: "missed" }], notices: [], briefing: { refs: ["current"] } });
  expect(agenda(space, [], zone, due)).toMatchObject({ reminders: [{ state: "missed" }], notices: [] });
  expect(agenda(space, [], zone, after).briefing).toBeUndefined();
});

it("groups simultaneous reminders into one notice without publishing private text", async () => {
  const { agenda, saveReminder } = await import("../src/assistant/personal/reminders.ts");
  const due = Date.parse("2027-01-03T11:00:00Z");
  const space = { grants: [], records: [] };
  for (const text of ["First errand", "Second errand"]) {
    expect(saveReminder(space, { kind: "reminder", ref: text, text, due, quiet: false }, due - 10_000)).toBe(true);
  }
  const { reminders, notices } = agenda(space, [], "UTC", due);
  expect(reminders).toHaveLength(2);
  expect(notices).toHaveLength(1);
  expect(JSON.stringify(notices)).not.toContain("errand");
});

it("runs a confirmed registered review once, revises its cadence, and keeps controls current across restart", async () => {
  const script = [tool("propose_recurring_check", { operation: "review-private-inbox", minutes: "60" })];
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-03T11:00:00Z"));
  onTestFinished(() => { clock.mockRestore(); });
  const { enter, restart } = await setup(undefined, script);
  await restart("same");
  let post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  let auth = headers((await read()).context);
  const act = async (op: string, ref: string) => (await post("personal/" + op, undefined, { ...auth, "X-Target": ref })).status;
  await post("chat", { text: "Check my open items every hour" }, auth);
  const { proposal, routines } = await read();
  expect(routines).toEqual([]);
  expect(proposal).toMatchObject({ kind: "routine", next: Date.now() + 3600000, minutes: 60 });
  expect(await act("confirm", proposal.ref)).toBe(204);
  const first = (await read()).routines[0];
  clock.mockReturnValue(proposal.next + 1500);
  await restart("same");
  post = await enter();
  auth = headers((await read()).context);
  const current = (await read()).routines[0];
  expect(current.history).toHaveLength(2);
  expect(current.next).toBe(proposal.next + 3600000);
  expect((await read()).routines[0].history).toHaveLength(2);
  expect(await act("pause", first.ref)).toBe(204);
  const paused = (await read()).routines[0];
  expect(paused.state).toBe("paused");
  expect(await act("resume", first.ref)).toBe(409);
  expect(await act("resume", paused.ref)).toBe(204);
  const original = (await read()).routines[0];
  script.push(tool("propose_recurring_check", { operation: "review-private-inbox", minutes: "120", replace: original.ref }));
  await post("chat", { text: "Make that every two hours" }, auth);
  const revised = (await read()).proposal;
  expect(revised.replace).toBe(original.ref);
  expect(await act("confirm", revised.ref)).toBe(204);
  const updated = (await read()).routines[0];
  expect(updated.minutes).toBe(120);
  expect(updated.history).toHaveLength(5);
  expect(await act("remove-routine", original.ref)).toBe(409);
  expect(await act("remove-routine", updated.ref)).toBe(204);
  expect((await read()).routines).toEqual([]);
});

it("declines an unregistered operation or executable fields before offering a schedule", async () => {
  const { routineTool } = await import("../src/assistant/personal/routines.ts");
  const offer = vi.fn();
  const plugin = routineTool(offer, []);
  for (const extra of [{ command: "unregistered" }, { operation: "unregistered" }]) {
    const input = { minutes: "60", operation: "review-private-inbox", ...extra };
    await expect(async () => plugin.execute(input, new AbortController().signal)).rejects.toThrow();
  }
  expect(offer).not.toHaveBeenCalled();
});

it("offers fresh approval after the review limit without reusing an old grant", async () => {
  const script = [tool("propose_recurring_check", { operation: "review-private-inbox", minutes: "60" })];
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-03T11:00:00Z"));
  onTestFinished(() => { clock.mockRestore(); });
  const { enter, restart } = await setup(undefined, script);
  await restart("same");
  let post = await enter();
  const read = async () => (await (await post("inbox")).json()).personal;
  const act = async (op: string, ref: string) => (await post("personal/" + op, undefined,
    { ...headers((await read()).context), "X-Target": ref })).status;
  await post("chat", { text: "Check hourly" }, headers((await read()).context));
  const offer = (await read()).proposal;
  expect(await act("confirm", offer.ref)).toBe(204);
  clock.mockReturnValue(offer.expires + 1);
  await restart("same");
  post = await enter();
  const expired = (await read()).routines[0];
  expect(expired).toMatchObject({ state: "paused", renewal: true });
  expect(await act("renew", expired.ref)).toBe(204);
  const review = await read();
  expect(review.routines[0].state).toBe("paused");
  expect(review.proposal.prior).toEqual({ minutes: 60, state: "paused" });
  expect(await act("confirm", review.proposal.ref)).toBe(204);
  expect((await read()).routines[0].state).toBe("active");
});
