import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { agenda, reportNotice, saveReminder } from "../src/assistant/personal/reminders.ts";
import { createScheduler } from "../src/assistant/personal/scheduler.ts";
import { findSpace, openPersonalStore, spaceFor } from "../src/assistant/personal/store.ts";

const due = Date.parse("2027-01-03T11:00:00Z");
async function setup(times = [due]) {
  const root = await mkdtemp(join(tmpdir(), "mc-personal-scheduler-"));
  const store = await openPersonalStore(root);
  const clock = vi.spyOn(Date, "now").mockReturnValue(due);
  onTestFinished(async () => {
    clock.mockRestore();
    store.close();
    await rm(root, { force: true, recursive: true });
  });
  await store.update(data => {
    for (const [index, time] of times.entries()) {
      saveReminder(spaceFor(data, []), { text: "Private " + index, kind: "reminder", ref: "ref", due: time, quiet: false }, time - 1);
    }
    saveReminder(spaceFor(data, ["other"]), { text: "Other", kind: "reminder", ref: "other", due, quiet: false }, due - 1);
  });
  const deliver = vi.fn(async (_input: { late: boolean; count: number }) => true);
  function start(current = () => true) {
    const scheduler = createScheduler(store, "UTC", () => {}, async () => ({ grants: [], current, count: () => 0 }), deliver);
    onTestFinished(() => scheduler.close());
    return scheduler;
  }
  async function attempt() {
    let result: number | undefined;
    await store.update(data => {
      const space = findSpace(data, [])!;
      const req = { url: "/v1/notices/attempt", headers: {
        "x-notice": space.reminders![0]!.notice.ref, "x-permission": "granted",
      } };
      result = reportNotice(req, "a".repeat(32), space, "UTC");
    });
    return result;
  }
  const read = async () => agenda(findSpace(await store.read(), []), [], "UTC");
  return { start, clock, deliver, read, attempt, store };
}

it("allows a viewer grace period then hands off one private group once across restart", async () => {
  const s = await setup([due, due]);
  const scheduler = s.start();
  await scheduler.refresh();
  expect(s.deliver).not.toHaveBeenCalled();
  s.clock.mockReturnValue(due + 5000);
  await scheduler.refresh();
  expect(s.deliver.mock.calls).toEqual([[{ late: false, count: 2 }]]);
  expect(await s.attempt()).toBeUndefined();
  expect(await s.read()).toMatchObject({ reminders: [{ state: "handed-off" }, { state: "handed-off" }], notices: [] });
  await scheduler.close();
  await s.start().refresh();
  expect(s.deliver).toHaveBeenCalledTimes(1);
});

it("catches up pending groups once on wake without replaying expired or quiet reminders", async () => {
  const s = await setup([due - 4 * 3600_000, due - 1000, due, due + 60_000]);
  await s.store.update(data => { findSpace(data, [])!.reminders![1]!.notice.state = "expired"; });
  s.clock.mockReturnValue(due + 3600_000);
  await s.start().refresh();
  await s.start().refresh();
  expect(s.deliver.mock.calls).toEqual([[{ late: true, count: 2 }]]);
  expect((await s.read()).reminders).toMatchObject([{ state: "missed" }, { state: "missed" },
    { state: "handed-off", late: true }, { state: "handed-off", late: true }]);
});

it("keeps viewer claims exclusive even when the viewer lease expires", async () => {
  const s = await setup();
  expect(await s.attempt()).toBeGreaterThan(0);
  for (const delay of [5000, 30_000, 90_000]) {
    s.clock.mockReturnValue(due + delay);
    await s.start().refresh();
  }
  expect(s.deliver).not.toHaveBeenCalled();
});

it("allows a browser fallback after definite refusal but does not replay an uncertain handoff", async () => {
  const s = await setup([due, due + 60_000]);
  s.clock.mockReturnValue(due + 5000);
  s.deliver.mockResolvedValueOnce(false);
  await s.start().refresh();
  expect(await s.attempt()).toBeGreaterThan(0);
  s.clock.mockReturnValue(due + 65_000);
  s.deliver.mockRejectedValueOnce(Error("Unknown outcome"));
  await s.start().refresh();
  await s.start().refresh();
  expect(s.deliver).toHaveBeenCalledTimes(2);
  expect((await s.read()).notices).toEqual([]);
});

it("never delivers after scope loss or during quiet hours", async () => {
  const s = await setup();
  s.clock.mockReturnValue(due + 5000);
  await s.start(() => false).refresh();
  s.clock.mockReturnValue(due + 12 * 3600_000);
  await s.start().refresh();
  expect(s.deliver).not.toHaveBeenCalled();
});

it("commits an exclusive claim before invoking the desktop transport", async () => {
  const s = await setup();
  s.clock.mockReturnValue(due + 5000);
  let browser: number | undefined = 0;
  s.deliver.mockImplementationOnce(async () => {
    browser = await s.attempt();
    await s.start().refresh();
    return true;
  });
  await s.start().refresh();
  expect(browser).toBeUndefined();
  expect(s.deliver).toHaveBeenCalledTimes(1);
});

it("refreshes the viewer even if a transport error leaves the reminder uncertain", async () => {
  const s = await setup();
  s.clock.mockReturnValue(due + 5000);
  s.deliver.mockRejectedValueOnce(Error("Unknown outcome"));
  const notify = vi.fn();
  const scheduler = createScheduler(s.store, "UTC", notify, async () => ({ grants: [], current: () => true, count: () => 0 }), s.deliver);
  onTestFinished(() => scheduler.close());
  await scheduler.refresh();
  expect(notify).toHaveBeenCalled();
  expect((await s.read()).reminders).toMatchObject([{ state: "missed" }]);
});

it("defers a daytime reminder on a quiet wake and dispatches once at local opening from the timer", async () => {
  const s = await setup([due, due + 12 * 3600_000]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const scheduler = s.start();
  s.clock.mockReturnValue(due - 1000);
  await scheduler.refresh();
  s.clock.mockReturnValue(due + 13 * 3600_000);
  await vi.advanceTimersByTimeAsync(1000);
  await scheduler.refresh();
  expect(s.deliver).not.toHaveBeenCalled();
  const data = await s.store.read();
  expect(findSpace(data, [])!.reminders!.map(row => row.notice.state)).toEqual(["queued", "expired"]);
  expect(findSpace(data, ["other"])!.reminders![0]!.notice.state).toBe("expired");
  s.clock.mockReturnValue(due + 21 * 3600_000);
  await vi.advanceTimersByTimeAsync(15_000);
  await vi.waitFor(() => expect(s.deliver).toHaveBeenCalled());
  await scheduler.close();
  expect(s.deliver.mock.calls).toEqual([[{ late: true, count: 1 }]]);
  await s.start().refresh();
  expect(s.deliver).toHaveBeenCalledTimes(1);
});

it.each(["quiet hours", "detach"])("releases a committed claim before dispatch on %s", async reason => {
  const s = await setup();
  const closing = Date.parse("2027-01-03T22:00:00Z");
  s.clock.mockReturnValue(closing - 1);
  let attached = true;
  const update = s.store.update;
  vi.spyOn(s.store, "update").mockImplementationOnce(async (...args) => {
    const data = await update(...args);
    if (reason === "quiet hours") s.clock.mockReturnValue(closing);
    else attached = false;
    return data;
  });
  const scheduler = s.start(() => attached);
  await scheduler.refresh();
  await scheduler.close();
  expect(s.deliver).not.toHaveBeenCalled();
  expect(findSpace(await s.store.read(), [])!.reminders![0]!.notice.state).toBe("queued");
  s.clock.mockReturnValue(closing + 10 * 3600_000);
  await s.start().refresh();
  await s.start().refresh();
  expect(s.deliver.mock.calls).toEqual([[{ late: true, count: 1 }]]);
});
