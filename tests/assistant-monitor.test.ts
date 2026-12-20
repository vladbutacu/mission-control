import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { GoogleReset, type GoogleDelta } from "../src/connectors/google/changes.ts";
import { googleReads } from "../src/connectors/google/reads.ts";
import { openPersonalStore } from "../src/assistant/personal/store.ts";
import { createMonitor } from "../src/assistant/personal/monitor.ts";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mc-personal-monitor-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  let clock = Date.parse("2026-03-19T10:00:00Z");
  const poll = vi.fn(async (_id: string | undefined, previous: string | undefined, _signal: AbortSignal): Promise<GoogleDelta> =>
    previous ? { cursor: "b", changes: previous === "b" ? [] : [{ id: "x", revision: "r", deleted: false }] }
      : { cursor: "a", changes: [] });
  const reads = { ...googleReads({ gmail: true, calendar: true }, async () => { throw Error("No network"); }), changes: poll };
  const shared = { email: "one@example.test", subject: "one", reads };
  const mail = { ...shared, providerId: "gmail" as const, calendars: [], monitor: "mail" };
  const agenda = { ...shared, providerId: "google-calendar" as const, monitor: "agenda",
    calendars: [{ id: "team", label: "Team", primary: false }] };
  let sources = [mail, agenda];
  async function start() {
    const store = await openPersonalStore(root);
    const monitor = createMonitor({ store, sources: async () => sources, now: () => clock, notify: () => {} });
    async function stop() { await monitor.close(); store.close(); }
    onTestFinished(stop);
    return { monitor, store, stop };
  }
  return { ...await start(), start, mail, agenda, poll, set: (next: typeof sources) => { sources = next; },
    advance() { clock += 360_000; } };
}

it("checks each monitored resource without a viewer and resumes pending changes from the last complete page", async () => {
  const s = await setup();
  await s.monitor.check();
  expect(s.poll.mock.calls.map(args => args[0])).toEqual([undefined, "team"]);
  s.advance();
  await s.monitor.check();
  const after = await s.store.read();
  expect(after.feeds.map(feed => [feed.cursor, feed.pending.length])).toEqual([["b", 1], ["b", 1]]);
  await s.stop();
  const next = await s.start();
  await next.monitor.check();
  expect(s.poll.mock.calls.slice(-2).map(args => args[1])).toEqual(["b", "b"]);
  expect((await next.store.read()).feeds.map(feed => feed.pending.length)).toEqual([1, 1]);
});

it("retains a failed page's cursor, advances the other account and clears pending evidence on reset", async () => {
  const s = await setup();
  // Hold the immediate reset retry while inspecting the interrupted feed.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  await s.monitor.check();
  s.advance();
  s.poll.mockRejectedValueOnce(Error("partial page"));
  await s.monitor.check();
  expect(s.monitor.status("mail").state).toBe("delayed");
  expect(s.monitor.status("agenda").state).toBe("current");
  expect((await s.store.read()).feeds.map(item => item.cursor)).toEqual(["a", "b"]);
  s.advance();
  s.poll.mockResolvedValueOnce({ cursor: "c", changes: [] }).mockRejectedValueOnce(new GoogleReset());
  await s.monitor.check();
  const after = await s.store.read();
  expect(after.feeds[0]?.cursor).toBe("c");
  expect(after.feeds[1]?.pending).toEqual([]);
  expect(s.monitor.status("agenda").state).toBe("gap");
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(0);
  expect(vi.getTimerCount()).toBe(0);
  await s.monitor.check();
  expect(s.monitor.status("agenda").state).toBe("current");
  expect(s.monitor.project().previousGap).toBe(true);
});

it("aborts an in-flight poll on withdrawal and discards late results, including after a restart", async () => {
  const s = await setup();
  let resolve!: (result: GoogleDelta) => void;
  s.poll.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const first = s.monitor.check();
  await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
  s.set([s.agenda]);
  const next = s.monitor.reset();
  expect(s.poll.mock.calls[0]?.[2].aborted).toBe(true);
  resolve({ cursor: "late", changes: [{ id: "revoked", revision: "late", deleted: false }] });
  await Promise.all([first, next]);
  expect((await s.store.read()).feeds).toHaveLength(1);
  expect(JSON.stringify(await s.store.read())).not.toContain("revoked");
  await s.stop();
  const resumed = await s.start();
  await resumed.monitor.check();
  expect((await resumed.store.read()).feeds[0]?.key).toContain("team");
  expect(s.poll.mock.calls.filter(([id]) => !id)).toHaveLength(1);
});

it("retains a cancellation across restart and reports checks separately for the selected calendars", async () => {
  const s = await setup();
  const calendars = ["team", "family", "work"].map(id => ({ id, label: id, primary: false }));
  s.set([{ ...s.agenda, calendars }]);
  await s.monitor.check();
  s.advance();
  s.poll.mockImplementation(async (id, previous) => {
    if (id === "family") throw new GoogleReset();
    if (id === "work") throw Error("offline");
    return { cursor: "b", changes: previous === "a" ? [{ id: "removed", revision: "cancelled", deleted: true }] : [] };
  });
  await s.monitor.check();
  expect(s.monitor.status("agenda").calendars?.map(row => [row.id, row.state])).toEqual([
    ["team", "current"], ["family", "gap"], ["work", "delayed"],
  ]);
  await s.stop();
  const next = await s.start();
  await next.monitor.check();
  expect((await next.store.read()).feeds[0]?.pending).toMatchObject([{ id: "removed", deleted: true }]);
});

it("retires changed advice, holds failed work for retry and stays quiet after a successful review", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const s = await setup();
  const { store, mail, poll } = s;
  let clock = Date.now();
  let round = 0;
  const review = createReviewer(store, async ({ tools }, signal) => {
    round++;
    if (round === 1) {
      const propose = tools.find(t => t.name === "propose_for_inbox")!;
      for (const title of ["Original", "Revised"]) {
        await propose.execute({ title, detail: "Read this", source: "1" }, signal);
      }
    }
    if (round === 2) throw Error("Reader unavailable");
    return "Complete";
  }, "UTC");
  const monitor = createMonitor({ store, sources: async () => [mail], now: () => clock, notify() {}, review });
  onTestFinished(() => monitor.close());
  const read = async () => monitor.project((await store.read()).advice);
  const next = () => { clock += 360_000; return monitor.check(); };
  await next();
  await next();
  expect((await read()).inbox?.map(item => item.title)).toEqual(["Revised"]);
  poll.mockResolvedValueOnce({ cursor: "c", changes: [{ id: "x", revision: "c", deleted: false }] });
  await next();
  expect(await read()).toEqual({ monitoring: "review-failed", inbox: [] });
  expect((await store.read()).feeds[0]?.pending).toHaveLength(1);
  await next();
  expect(await read()).toEqual({ monitoring: "current", inbox: [] });
  await next();
  expect(round).toBe(3);
  expect((await store.read()).feeds[0]?.pending).toEqual([]);
});

it("keeps an attachment-only message from blocking unrelated Inbox advice", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail } = await setup();
  const pending = ["photo", "meeting"].map(id => ({ id, revision: "a", deleted: false }));
  await store.update(data => { data.feeds = [{ key: "mail", pending }]; });
  mail.reads.readMail = googleReads({ gmail: true, calendar: false }, async () => ({
    id: "photo", threadId: "thread", payload: {
      mimeType: "image/png", filename: "image.png", headers: [{ name: "Subject", value: "A photo" }],
    },
  })).readMail;
  const review = createReviewer(store, async ({ tools }, signal) => {
    const photo = await tools.find(t => t.name === "read_gmail")!.execute({ id: "photo" }, signal);
    expect(photo).toMatchObject({ id: "photo", subject: "A photo", bodyStatus: "unavailable" });
    await tools.find(t => t.name === "propose_for_inbox")!.execute({
      source: "2", title: "Meeting moved", detail: "Check the new time.",
    }, signal);
    return "Complete";
  }, "UTC");
  await review([{ key: "mail", source: mail }], new AbortController().signal);
  expect(await store.read()).toMatchObject({ feeds: [{ pending: [] }], advice: [{ id: "meeting" }] });
});

it("holds a supporting mail withdrawal during a calendar outage, then retires the dependent advice", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail, agenda, poll } = await setup();
  let round = 0;
  let clock = Date.now();
  mail.reads.readMail = async () => ({ id: "confirmation", threadId: "thread", text: "Confirmed." });
  const review = createReviewer(store, async ({ text, tools }, signal) => {
    round++;
    if (round === 1) {
      await tools.find(t => t.name === "read_gmail")!.execute({ id: "confirmation" }, signal);
      await tools.find(t => t.name === "propose_for_inbox")!.execute({
        title: "Check event", detail: "See confirmation", source: "1",
      }, signal);
    } else {
      expect(text).toContain("confirmation");
    }
    return "Complete";
  }, "UTC");
  const monitor = createMonitor({ store, sources: async () => [agenda, mail], now: () => clock, notify() {}, review });
  onTestFinished(() => monitor.close());
  const read = async () => monitor.project((await store.read()).advice);
  const next = () => { clock += 360_000; return monitor.check(); };
  await next();
  poll.mockResolvedValueOnce({ cursor: "b", changes: [{ id: "event", revision: "1", deleted: false }] })
    .mockResolvedValueOnce({ cursor: "b", changes: [] });
  await next();
  expect((await read()).inbox).toHaveLength(1);
  poll.mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce({ cursor: "c", changes: [{ id: "confirmation", revision: "2", deleted: true }] });
  await next();
  expect(await read()).toEqual({ monitoring: "delayed", inbox: [] });
  expect((await store.read()).feeds[1]?.pending).toHaveLength(1);
  expect(round).toBe(1);
  poll.mockResolvedValue({ cursor: "d", changes: [] });
  await next();
  expect(round).toBe(2);
  expect(await read()).toEqual({ monitoring: "current", inbox: [] });
});

it("withdraws advice derived from an earlier Inbox item when its source is disconnected", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail, agenda, poll } = await setup();
  let active = [mail, agenda];
  let clock = Date.now();
  const review = createReviewer(store, async ({ text, tools }, signal) => {
    const { existing } = JSON.parse(text);
    await tools.find(t => t.name === "propose_for_inbox")!.execute({
      title: existing.length ? "Calendar update" : "Mail", detail: existing[0]?.detail ?? "Private instructions", source: "1",
    }, signal);
    return "Complete";
  }, "UTC");
  const monitor = createMonitor({ store, sources: async () => active, now: () => clock, notify() {}, review });
  onTestFinished(() => monitor.close());
  const next = () => { clock += 360_000; return monitor.check(); };
  await next();
  const empty = { cursor: "b", changes: [] };
  poll.mockResolvedValueOnce({ cursor: "b", changes: [{ id: "mail", revision: "1", deleted: false }] })
    .mockResolvedValueOnce(empty);
  await next();
  poll.mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({ cursor: "c", changes: [{ id: "event", revision: "1", deleted: false }] });
  await next();
  expect((await store.read()).advice?.map(row => row.item.detail)).toEqual(["Private instructions", "Private instructions"]);
  active = [agenda];
  poll.mockResolvedValueOnce(empty);
  await monitor.reset();
  expect((await store.read()).advice).toEqual([]);
});

it.each(["metadata", "separate reads", "shared search"])("retires only the affected proposal with %s", async mode => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail, poll } = await setup();
  let clock = Date.now();
  const ids = ["lease", "travel"];
  mail.reads.readMail = async id => ({ id, threadId: id, text: id });
  mail.reads.searchMail = async () => ({ messages: ids.map(id => ({ id, threadId: id })) });
  const review = createReviewer(store, async ({ text, tools }, signal) => {
    const { changes } = JSON.parse(text);
    const propose = tools.find(t => t.name === "propose_for_inbox")!;
    if (mode === "shared search" && changes.length === 2) {
      await tools.find(t => t.name === "search_gmail")!.execute({ query: "in:inbox" }, signal);
    }
    for (const change of changes) if (!change.cancelled) {
      if (mode === "separate reads") await tools.find(t => t.name === "read_gmail")!.execute({ id: change.id }, signal);
      await propose.execute({ title: change.id, detail: "Review", source: change.number }, signal);
    }
    return "Complete";
  }, "UTC");
  const monitor = createMonitor({ store, sources: async () => [mail], now: () => clock, notify() {}, review });
  onTestFinished(() => monitor.close());
  const next = () => { clock += 360_000; return monitor.check(); };
  await next();
  poll.mockResolvedValueOnce({ cursor: "b", changes: ids.map(id => ({ id, threadId: id, revision: "1", deleted: false })) });
  await next();
  expect((await store.read()).advice).toHaveLength(2);
  const removed = mode === "shared search" ? "travel" : "lease";
  poll.mockResolvedValueOnce({ cursor: "c", changes: [{ id: removed, revision: "2", deleted: true }] });
  await next();
  expect(monitor.project((await store.read()).advice).inbox?.map(item => item.title)).toEqual(ids.filter(id => id !== removed));
});

it("keeps background changes pending if a broad search returns incomplete evidence", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail } = await setup();
  const second = { ...mail, email: "two@example.test", subject: "two", monitor: "second",
    reads: { ...mail.reads, searchMail: async () => ({ messages: [] }) } };
  let clock = Date.now();
  const review = createReviewer(store, async ({ tools }, signal) => {
    await tools.find(t => t.name === "search_gmail")!.execute({ query: "meeting" }, signal);
    return "Complete";
  }, "UTC");
  const monitor = createMonitor({ store, sources: async () => [mail, second], now: () => clock, notify() {}, review });
  onTestFinished(() => monitor.close());
  await monitor.check();
  clock += 360_000;
  await monitor.check();
  expect(monitor.project().monitoring).toBe("review-failed");
  expect((await store.read()).feeds[0]?.pending).toHaveLength(1);
});

it("reconciles an Inbox correction with the original account and thread after an outage", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail, agenda, poll } = await setup();
  let clock = Date.now();
  const inputs: { existing: unknown[]; changes: unknown[] }[] = [];
  const review = createReviewer(store, async ({ text, tools }, signal) => {
    inputs.push(JSON.parse(text));
    if (inputs.length === 1) {
      await tools.find(t => t.name === "propose_for_inbox")!.execute({
        source: "1", title: "Prepare slides", detail: "Review before Friday.",
      }, signal);
    } else if (inputs.length === 2) {
      await tools.find(t => t.name === "propose_for_inbox")!.execute({
        source: "2", title: "Renew pass", detail: "Expires tomorrow.",
      }, signal);
    } else {
      expect(tools.some(t => t.name === "propose_for_inbox")).toBe(false);
      await tools.find(t => t.name === "withdraw_from_inbox")!.execute({ item: "1" }, signal);
    }
    return "Complete";
  }, "UTC");
  const monitor = createMonitor({ store, sources: async () => [mail, agenda], now: () => clock, notify() {}, review });
  onTestFinished(() => monitor.close());
  const next = () => { clock += 360_000; return monitor.check(); };
  await next();
  const empty = { cursor: "b", changes: [] };
  poll.mockResolvedValueOnce({ cursor: "b", changes: [{ id: "invite", threadId: "talk", revision: "1", deleted: false }] })
    .mockResolvedValueOnce(empty);
  await next();
  poll.mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce({
    cursor: "c", changes: [{ id: "event", summary: "Friday slides cancelled", revision: "2", deleted: true },
      { id: "pass", summary: "Pass expires", revision: "1", deleted: false }],
  });
  await next();
  expect(inputs).toHaveLength(2);
  const inbox = async () => monitor.project((await store.read()).advice).inbox;
  const healthy = await inbox();
  expect(healthy).toMatchObject([{ title: "Renew pass" }]);
  expect(inputs[1]?.existing).toEqual([]);
  expect(inputs[1]).toMatchObject({ coverage: { available: 1, total: 2 } });
  poll.mockResolvedValue(empty);
  await next();
  expect(inputs[0]?.changes).toMatchObject([{ threadId: "talk" }]);
  expect(inputs[2]?.changes).toMatchObject([{ id: "event", cancelled: true }, { id: "pass" }]);
  expect(inputs[2]).toMatchObject({ coverage: { available: 2, total: 2 } });
  expect(inputs[2]?.existing).toMatchObject([{ suggestedAt: expect.any(String), id: "invite", threadId: "talk", account: mail.email, provider: "Gmail" }]);
  expect(await inbox()).toEqual(healthy);
  await next();
  expect(inputs).toHaveLength(3);
});

async function outage() {
  const { store, mail, agenda } = await setup();
  const healthy = { key: "mail", source: mail };
  const full = [healthy, { key: "agenda", source: agenda, calendarId: "team" }];
  const add = (...ids: string[]) => store.update(data => {
    data.feeds[0]!.pending.push(...ids.map(id => ({ id, revision: "1", deleted: false })));
  });
  await store.update(data => {
    data.feeds = full.map(({ key }) => ({ key, pending: [] }));
    data.advice = ["first", "second"].map((id, i) => ({
      id, key: "mail", access: i ? ["mail"] : ["mail", "agenda"], recheck: true,
      evidence: [JSON.stringify(["mail", false, "shared"])],
      item: { ref: id, title: id, detail: id, at: Date.now(), source: { provider: "Gmail", account: mail.email } },
    }));
  });
  return { store, healthy, full, add, signal: new AbortController().signal };
}

it("holds both suggestions when shared evidence is pending during a partial outage", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, add, healthy, full, signal } = await outage();
  await add("shared", "other");
  const review = createReviewer(store, async () => "Complete", "UTC");
  await review([healthy], signal);
  expect((await store.read()).advice?.map(row => row.recheck)).toEqual([true, true]);
  await review(full, signal);
  expect((await store.read()).advice).toEqual([]);
});

it("resumes deferred reviews from the last successful batch after interruption", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, add, healthy, full, signal } = await outage();
  const batches: string[][] = [];
  const review = createReviewer(store, async ({ text }) => {
    batches.push(JSON.parse(text).changes.map((row: { id: string }) => row.id));
    if (batches.length === 4) throw Error("interrupted");
    return "Complete";
  }, "UTC");
  for (const id of ["one", "two"]) {
    await add(id);
    await review([healthy], signal);
  }
  await expect(review(full, signal)).rejects.toThrow("interrupted");
  expect((await store.read()).advice?.[0]?.recheck).toBe(true);
  await review(full, signal);
  expect(batches).toEqual([["one"], ["two"], ["one"], ["two"], ["two"]]);
  expect((await store.read()).advice?.[0]?.recheck).toBeUndefined();
});

it("retains confirmed spaces while disconnected without scheduling their reminders", async () => {
  const { createScheduler } = await import("../src/assistant/personal/scheduler.ts");
  const s = await setup();
  const saved = await s.store.update(data => {
    data.spaces = [{ grants: ["paused"], records: [], reminders: [{
      text: "Private", notice: { id: "p", revision: 1, ref: "r", from: Date.now() - 10_000, until: Date.now() + 60_000, state: "queued" }
    }] }];
  });
  s.set([]);
  await s.monitor.reset();
  await s.stop();
  const next = await s.start();
  await next.monitor.check();
  const deliver = vi.fn(async () => true);
  const scheduler = createScheduler(next.store, "UTC", () => {}, async () => ({
    grants: [], current: () => true, count: () => 0
  }), deliver);
  await scheduler.refresh();
  await scheduler.close();
  expect(deliver).not.toHaveBeenCalled();
  expect((await next.store.read()).spaces).toEqual(saved.spaces);
});

it.each(["a", "shared"])("retires both suggestions when their shared supporting message %s disappears", async support => {
  const { createReviewer, invalidate } = await import("../src/assistant/personal/advice.ts");
  const { store, mail } = await setup();
  const resources = [{ key: "mail", source: mail }];
  const signal = new AbortController().signal;
  mail.reads.readMail = async () => ({ id: support, text: "Evidence" });
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["a", "b"].map(id => ({ id, revision: "1", deleted: false })) }];
  });
  const review = createReviewer(store, async ({ tools }) => {
    await tools.find(t => t.name === "read_gmail")!.execute({ id: support }, signal);
    for (const source of ["1", "2"]) {
      await tools.find(t => t.name === "propose_for_inbox")!.execute({ source, title: source, detail: "Review" }, signal);
    }
    return "Complete";
  }, "UTC");
  await review(resources, signal);
  expect((await store.read()).advice).toHaveLength(2);
  await store.update(data => {
    const changes = [{ id: support, revision: "2", deleted: true }];
    data.feeds[0]!.pending = changes;
    invalidate(data, "mail", changes);
  });
  await createReviewer(store, async () => "Complete", "UTC")(resources, signal);
  expect((await store.read()).advice).toEqual([]);
});

it("acknowledges only successful context-sized batches and retries the remainder", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail } = await setup();
  const resources = [{ key: "mail", source: mail }];
  const signal = new AbortController().signal;
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["a", "b"].map(id => ({
      id, revision: "1", deleted: false, summary: "x".repeat(512),
    })) }];
  });
  const seen: string[] = [];
  const review = createReviewer(store, async ({ text }) => {
    const { changes } = JSON.parse(text);
    expect(changes).toHaveLength(1);
    seen.push(changes[0].id);
    if (seen.length === 2) throw Error("offline");
    return "Done";
  }, "UTC", 1000);
  await expect(review(resources, signal)).rejects.toThrow("offline");
  expect((await store.read()).feeds[0]?.pending.map(row => row.id)).toEqual(["b"]);
  await review(resources, signal);
  expect(seen).toEqual(["a", "b", "b"]);
  expect((await store.read()).feeds[0]?.pending).toEqual([]);
});

it.each(["context", "tool burst"])("subdivides monitoring on provider limit %s", async kind => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { createInference } = await import("../src/assistant/personal/inference.ts");
  const { store, mail } = await setup();
  const resources = [{ key: "mail", source: mail }];
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["a", "b"].map(id => ({ id, revision: "1", deleted: false })) }];
  });
  const burst = Array.from({ length: 65 }, (_, i) => ({
    id: String(i), function: { name: "propose_for_inbox", arguments: "{}" },
  }));
  const calls = vi.fn().mockResolvedValueOnce(kind === "context"
    ? Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 })
    : Response.json({ choices: [{ message: { tool_calls: burst } }] }))
    .mockImplementation(async () => Response.json({ choices: [{ message: { content: "Ok" } }] }));
  vi.stubGlobal("fetch", calls);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const infer = createInference({ name: "test", baseUrl: "http://localhost", model: "test", api: "openai-completions" });
  await createReviewer(store, infer, "UTC")(resources, new AbortController().signal);
  expect(calls).toHaveBeenCalledTimes(3);
  expect((await store.read()).feeds[0]?.pending).toEqual([]);
});

it("splits deferred context without starving decisions stored in a different order", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, full, signal } = await outage();
  await store.update(data => {
    data.feeds[0]!.deferred = ["second", "first"].map(id => ({
      batch: 1, refs: [id], change: { id, revision: "1", deleted: false },
    }));
  });
  const calls: string[] = [];
  const review = createReviewer(store, async ({ text }) => {
    const { changes, existing } = JSON.parse(text);
    expect(existing[0].id).toBe(changes[0].id);
    calls.push(changes[0].id);
    return "Complete";
  }, "UTC", 1000);
  await review(full, signal);
  expect(calls).toEqual(["second", "first"]);
  expect((await store.read()).feeds[0]?.deferred).toBeUndefined();
  expect((await store.read()).advice?.some(row => row.recheck)).toBe(false);
});

it("keeps an oversized change pending without blocking unrelated updates", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { ContextExceeded } = await import("../src/assistant/personal/provider.ts");
  const { store, mail } = await setup();
  const resources = [{ key: "mail", source: mail }];
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["large", "small"].map(id => ({ id, revision: "1", deleted: false })) }];
  });
  const review = createReviewer(store, async ({ text }) => {
    if (JSON.parse(text).changes[0].id === "large") throw new ContextExceeded();
    return "Complete";
  }, "UTC");
  await expect(review(resources, new AbortController().signal)).rejects.toBeInstanceOf(ContextExceeded);
  expect((await store.read()).feeds[0]?.pending.map(row => row.id)).toEqual(["large"]);
});

it("reviews new changes when existing advice exceeds the provider context", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { ContextExceeded } = await import("../src/assistant/personal/provider.ts");
  const { store, add, full, signal } = await outage();
  await add("new", "next");
  const reviewed: string[] = [];
  const review = createReviewer(store, async ({ text }) => {
    const { changes, existing } = JSON.parse(text);
    if (existing.some((item: { id: string }) => item.id === "first")) throw new ContextExceeded();
    for (const change of changes) if (change.number) reviewed.push(change.id);
    return "Complete";
  }, "UTC");
  await expect(review(full, signal)).rejects.toBeInstanceOf(ContextExceeded);
  expect(reviewed).toEqual(["new", "next"]);
  expect((await store.read()).feeds[0]?.deferred?.map(row => row.refs)).toEqual([["first"], ["first"]]);
  expect((await store.read()).feeds[0]?.pending).toEqual([]);
});

it("retains both read evidence and explicitly cited supporting changes", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail } = await setup();
  mail.reads.readMail = async id => ({ id, text: "Evidence" });
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["a", "b", "c"].map(id => ({ id, revision: "1", deleted: false })) }];
  });
  const review = createReviewer(store, async ({ tools }, signal) => {
    const read = tools.find(t => t.name === "read_gmail")!;
    const propose = tools.find(t => t.name === "propose_for_inbox")!;
    for (const id of ["a", "c"]) await read.execute({ id }, signal);
    await propose.execute({ source: "1", title: "First", detail: "Review" }, signal);
    await propose.execute({ source: "2", supporting: "3", title: "Second", detail: "Review" }, signal);
    return "Complete";
  }, "UTC");
  await review([{ key: "mail", source: mail }], new AbortController().signal);
  const second = (await store.read()).advice?.find(row => row.id === "b");
  expect(second?.evidence).toEqual(expect.arrayContaining(["a", "b", "c"].map(id => JSON.stringify(["mail", false, id]))));
});

it("reports current coverage and later review failures separately from a past gap", async () => {
  const { store, mail, poll } = await setup();
  let time = Date.now();
  const review = vi.fn(async () => {});
  const monitor = createMonitor({ store, sources: async () => [mail], now: () => time, notify() {}, review });
  onTestFinished(() => monitor.close());
  await monitor.check();
  time += 360_000;
  poll.mockRejectedValueOnce(new GoogleReset());
  await monitor.check();
  expect(monitor.project().monitoring).toBe("gap");
  await monitor.check();
  expect(monitor.status("mail").state).toBe("current");
  expect(monitor.project()).toMatchObject({ monitoring: "current", previousGap: true, inbox: [] });
  time += 360_000;
  review.mockRejectedValueOnce(Error("offline"));
  await monitor.check();
  expect(monitor.project()).toMatchObject({ monitoring: "review-failed", previousGap: true });
});

it("retires advice when a correction in the same thread lands in a later batch", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { store, mail } = await setup();
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["initial", "correction"].map(id =>
      ({ id, threadId: "shared", revision: "1", deleted: false })) }];
  });
  const review = createReviewer(store, async ({ text, tools }, signal) => {
    if (JSON.parse(text).changes[0].id === "initial") {
      await tools.find(tool => tool.name === "propose_for_inbox")!.execute({
        source: "1", title: "Reply today", detail: "Confirm the time",
      }, signal);
    }
    return "Complete";
  }, "UTC", 1);
  await review([{ key: "mail", source: mail }], new AbortController().signal);
  expect((await store.read()).advice).toEqual([]);
});

it("withholds Inbox counts while a successful poll is awaiting review", async () => {
  const { store, mail } = await setup();
  let ready!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { ready = resolve; });
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const notify = vi.fn();
  const monitor = createMonitor({ store, sources: async () => [mail], notify,
    async review() { ready(); await blocked; },
  });
  onTestFinished(() => monitor.close());
  const checking = monitor.check();
  try {
    await entered;
    expect(notify).toHaveBeenCalled();
    expect(monitor.project().monitoring).toBe("checking");
  } finally {
    resume();
    await checking;
  }
  expect(monitor.project().monitoring).toBe("current");
});

it("resumes a large Gmail backlog from durable progress without rereading completed batches", async () => {
  const s = await setup();
  s.set([s.mail]);
  const ids = Array.from({ length: 400 }, (_, i) => String(i));
  const fetched: string[] = [];
  let histories = 0;
  let offline = true;
  s.poll.mockImplementation(googleReads({ gmail: true, calendar: false }, async url => {
    if (url.pathname.endsWith("/profile")) return { historyId: "100" };
    if (url.pathname.endsWith("/history")) {
      histories++;
      return { historyId: "600", history: [{ messagesAdded: ids.map(id => ({ message: { id } })) }] };
    }
    const id = url.pathname.split("/").at(-1)!;
    if (offline && id === "64") throw Error("offline");
    fetched.push(id);
    return { id, threadId: id, historyId: "500", labelIds: ["INBOX"], payload: {} };
  }).changes);
  for (let i = 0; i < 10 && s.monitor.status("mail").state === "checking"; i++) await s.monitor.check();
  expect(s.monitor.status("mail").state).toBe("delayed");
  expect((await s.store.read()).feeds[0]?.pending).toHaveLength(64);
  await s.stop();
  offline = false;
  const restarted = await s.start();
  for (let i = 0; i < 30 && restarted.monitor.status("mail").state === "checking"; i++) await restarted.monitor.check();
  expect(restarted.monitor.status("mail").state).toBe("current");
  const feed = (await restarted.store.read()).feeds[0]!;
  expect(feed.cursor).toBe("600");
  expect(feed.pending.map(item => item.id)).toEqual(ids);
  expect(fetched).toEqual(ids);
  expect(histories).toBe(1);
});

it("does not multiply the tool budget after reads have started", async () => {
  const { createReviewer } = await import("../src/assistant/personal/advice.ts");
  const { ToolLimitExceeded } = await import("../src/assistant/personal/provider.ts");
  const { store, mail } = await setup();
  await store.update(data => {
    data.feeds = [{ key: "mail", pending: ["a", "b"].map(id => ({ id, revision: "1", deleted: false })) }];
  });
  const infer = vi.fn().mockRejectedValue(new ToolLimitExceeded());
  await expect(createReviewer(store, infer, "UTC")([{ key: "mail", source: mail }], new AbortController().signal))
    .rejects.toThrow();
  expect(infer).toHaveBeenCalledTimes(1);
  expect((await store.read()).feeds[0]?.pending).toHaveLength(2);
});
