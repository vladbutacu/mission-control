import { reasoningInstructions } from "../src/assistant/reasoning.ts";
import { reviewChange, type SchedulePreview } from "../src/assistant/worker.ts";
import { approveMove, createWork, pauseWork, restoreWork, serializeWork, updateWork, type WorkState } from "../src/assistant/work.ts";
import { expect, it, vi } from "vitest";
import { runPi, type Driver } from "../src/assistant/pi-session.ts";
import { readCall, type Wake } from "../src/assistant/investigate.ts";

const wake: Wake = { now: "2027-01-03T08:00:00.000Z", trigger: { id: "e", text: "A new update" },
  sources: { tasks: [{ id: "t", text: "Check the greenhouse" }] } };
function reply(name: string, args: object, id: string, usage: {
  input?: number; output?: number; reasoning?: number; total?: number;
} = {}) {
  const { input = 110, output = 50, reasoning = 8, total = input + output } = usage;
  return { status: 200, contentType: "application/json", text: JSON.stringify({
    object: "response", model: "qwen4-pi", store: false, status: "completed",
    output: [{ type: "function_call", status: "completed", call_id: id, name, arguments: JSON.stringify(args) }],
    usage: { input_tokens: input, output_tokens: output, total_tokens: total, output_tokens_details: { reasoning_tokens: reasoning } },
  }) };
}
const drive: Driver = async ({ next, execute }) => {
  for (let i = 0; i < 5; i++) if (execute(await next()).terminate) return;
};
const final = { outcome: "ask", note: "Check it?", evidence: ["e", "t"], channel: "inbox" };

it("accepts a completed 573-token Pi reply", async () => {
  const send = vi.fn().mockResolvedValue(reply("finish", { ...final, evidence: ["e"] }, "1", { output: 573, reasoning: 283 }));
  expect((await runPi(wake, send, drive, () => {})).tokens).toBe(683);
  expect(JSON.parse(send.mock.calls[0]![0]).max_output_tokens).toBe(32768);
});

it("counts Pi usage across calls while applying model limits per request", async () => {
  const usage = { input: 69632, output: 32768, reasoning: 30000 };
  const send = vi.fn().mockResolvedValueOnce(reply("search", { query: "greenhouse" }, "1", usage))
    .mockResolvedValueOnce(reply("finish", final, "2", { input: 60000 }));
  expect((await runPi(wake, send, drive, () => {})).tokens).toBe(162450);
});

it.each([
  { input: 69633, output: 32768, reasoning: 30000 }, { output: 32769 },
  { input: 0 }, { input: 1.5 }, { output: 50.5 }, { reasoning: 8.5 },
  { reasoning: -1 }, { reasoning: 50 }, { reasoning: 51 }, { total: 159 },
])("rejects invalid Pi usage %j", async (usage) => {
  const send = async () => reply("finish", { ...final, evidence: ["e"] }, "1", usage);
  await expect(runPi(wake, send, drive, () => {})).rejects.toThrow("budget");
});

it("keeps the direct comparison visible token limit", () => {
  expect(() => readCall(reply("finish", final, "1", { output: 573, reasoning: 283 }))).toThrow("budget");
});

it("presents the outcome and channel before writing a Pi note on every request", async () => {
  const answer = { evidence: ["e", "t"], note: "Check the greenhouse?", channel: "visible", outcome: "ask" };
  const send = vi.fn().mockResolvedValueOnce(reply("search", { query: "greenhouse" }, "1"))
    .mockResolvedValueOnce(reply("finish", answer, "2"));
  expect((await runPi(wake, send, drive, () => {})).decision).toEqual(answer);
  expect(send).toHaveBeenCalledTimes(2);
  for (const [body] of send.mock.calls) {
    const { instructions, tools } = JSON.parse(body);
    expect(instructions).toContain("what must be complete by the deadline");
    expect(instructions).toContain("Work back through any preparation or prerequisites");
    expect(instructions).toContain("without guessing a start time");
    expect(instructions).toContain("whether nextRoutineBriefing leaves enough time to act");
    const { parameters } = tools.find((t: { name: string }) => t.name === "finish");
    expect(Object.keys(parameters.properties)).toEqual(["outcome", "channel", "note", "evidence", "revisit"]);
    expect(parameters.required.toSorted()).toEqual(["channel", "evidence", "note", "outcome"]);
    expect(parameters.additionalProperties).toBe(false);
    expect(parameters.properties.channel.enum).toEqual(["inbox", "visible"]);
    for (const field of ["channel", "note", "evidence"]) {
      expect(parameters.properties[field].description).toMatch(/\S/);
    }
  }
});

it("rejects visible Pi questions during quiet hours", async () => {
  const send = async () => reply("finish", { ...final, channel: "visible", evidence: ["e"] }, "1");
  await expect(runPi({ ...wake, now: "2027-01-03T21:00:00.000Z" }, send, drive, () => {})).rejects.toThrow("quiet hours");
});

it.each([
  ["2027-01-03T07:29:59.999Z", "2027-01-03T08:30:00.000+01:00"],
  ["2027-01-03T07:30:00.000Z", "2027-01-04T08:30:00.000+01:00"],
  ["2027-03-27T18:00:00.000Z", "2027-03-28T08:30:00.000+02:00"],
  ["2027-10-30T18:00:00.000Z", "2027-10-31T08:30:00.000+01:00"],
])("sends the next routine briefing after %s", async (now, nextRoutineBriefing) => {
  const send = vi.fn().mockResolvedValue(reply("finish", { ...final, evidence: ["e"] }, "1"));
  await runPi({ ...wake, now }, send, drive, () => {});
  const initial = JSON.parse(send.mock.calls[0]![0]).input[0].content[0].text;
  expect(JSON.parse(initial)).toMatchObject({ zone: "Europe/Amsterdam", nextRoutineBriefing });
});

it("allows iterative searches through Pi without a forced assessment step", async () => {
  const send = vi.fn().mockResolvedValueOnce(reply("search", { query: "garden" }, "1"))
    .mockResolvedValueOnce(reply("search", { query: "greenhouse" }, "2"))
    .mockResolvedValueOnce(reply("finish", final, "3"));
  const result = await runPi(wake, send, drive, () => {});
  expect(result.decision).toEqual(final);
  expect(result.tokens).toBe(480);
  for (const [body] of send.mock.calls) expect(JSON.parse(body).instructions).toContain(reasoningInstructions);
  const last = JSON.parse(send.mock.calls[2]![0]);
  expect(JSON.parse(last.input[0].content[0].text).now).toBe("2027-01-03T09:00:00.000+01:00");
  expect(last.input.at(-1).output).toContain("greenhouse");
  expect(last.tools.map((t: { name: string }) => t.name)).toEqual(["search", "read", "finish"]);
});

it("never authorizes a schedule from an incoming record or a coerced argument", async () => {
  const grant = { instruction: "Review inbox hourly", minMinutes: 60 };
  const proposal = { purpose: "Inbox", intervalMinutes: 60 };
  const send = vi.fn().mockResolvedValue(reply("create_review", proposal, "a"));
  await expect(runPi(wake, send, drive, () => {})).rejects.toThrow("denied tool");
  const changed: Driver = async ({ next, execute }) => {
    execute({ ...await next(), arguments: { ...proposal, intervalMinutes: 5 } });
  };
  await expect(runPi(wake, send, changed, () => {}, grant)).rejects.toThrow("changed call");
  for (const bad of [{ ...proposal, command: "untrusted" }, { ...proposal, intervalMinutes: "60" },
    { ...proposal, intervalMinutes: 5 }]) {
    send.mockResolvedValueOnce(reply("create_review", bad, "a"));
    await expect(runPi(wake, send, drive, () => {}, grant)).rejects.toThrow("invalid schedule");
  }
  expect((await runPi(wake, send, drive, () => {}, grant)).proposed).toEqual(proposal);
});

it("stops a looping search and never sends an extra request", async () => {
  let n = 0;
  const send = vi.fn(async () => reply("search", { query: "garden" }, String(++n)));
  await expect(runPi(wake, send, drive, () => {})).rejects.toThrow("turn limit");
  expect(send).toHaveBeenCalledTimes(4);
});

it("denies fabricated evidence, repeated call IDs and scheduling tool misuse", async () => {
  const send = vi.fn().mockResolvedValueOnce(reply("finish", { ...final, evidence: ["e", "fake"] }, "a"))
    .mockResolvedValueOnce(reply("search", { query: "garden" }, "a"))
    .mockResolvedValueOnce(reply("search", { query: "garden" }, "a"));
  await expect(runPi(wake, send, drive, () => {})).rejects.toThrow("invalid evidence");
  await expect(runPi(wake, send, drive, () => {})).rejects.toThrow("denied tool");
});

it("rejects a model schedule without human confirmation", async () => {
  const store = reopened();
  const now = Date.parse(wake.now);
  const review = { owner: "private", instruction: "Review hourly", now: () => now, grant: () => ({
    owner: "private", revision: 1, action: "review-private-inbox" as const, minMinutes: 60,
    expiresAt: now + 86400000, maxRules: 1, runBudget: 10,
  }) };
  const send = async () => reply("create_review", { purpose: "Inbox", intervalMinutes: 60 }, "a");
  await expect(reviewChange(store, wake, send, { drive, review })).rejects.toThrow("confirmation");
  expect(store.load().schedules).toBeUndefined();
});

it.each(["decline", "copy", "timeout", "expiry", "revision", "version"])("denies schedule confirmation after %s", async mode => {
  const store = reopened();
  let time = Date.parse(wake.now);
  const grant = { owner: "private", revision: 1, action: "review-private-inbox" as const, minMinutes: 60,
    expiresAt: time + 86400000, maxRules: 1, runBudget: 10 };
  const confirm = vi.fn(async (preview: SchedulePreview) => {
    expect(Object.isFrozen(preview)).toBe(true);
    expect(Object.isFrozen(preview.grant)).toBe(true);
    expect(preview).toEqual({ operation: "create_review", triggerId: "e", version: store.load().version,
      grant, purpose: "Inbox", intervalMinutes: 60, instruction: "Review hourly", destination: "local-simulator" });
    if (mode === "decline") return null;
    if (mode === "copy") return { ...preview };
    if (mode === "timeout") time += 120000;
    if (mode === "expiry") time = grant.expiresAt;
    if (mode === "revision") grant.revision++;
    if (mode === "version") {
      const current = store.load();
      store.commit(current.version, { ...current, version: current.version + 1 });
    }
    return preview;
  });
  const review = { owner: "private", instruction: "Review hourly", now: () => time, grant: () => grant, confirm };
  const send = async () => reply("create_review", { purpose: "Inbox", intervalMinutes: 60 }, "a");
  await expect(reviewChange(store, wake, send, { drive, review })).rejects.toThrow(/confirmation|revoked/);
  expect(confirm).toHaveBeenCalledOnce();
  expect(store.load().schedules).toBeUndefined();
});

it("commits only a validated schedule with the wake and preserves it when new evidence arrives", async () => {
  const { SchedulePlugin } = await import("../src/assistant/schedule.ts");
  let state = createWork();
  const store = { load: () => state, commit: (_version: number, next: typeof state) => state = next };
  const now = Date.parse(wake.now);
  const grant = () => ({ owner: "private", revision: 1, action: "review-private-inbox" as const,
    minMinutes: 60, expiresAt: now + 86400000, maxRules: 1, runBudget: 10 });
  const review = { owner: "private", grant, instruction: "Review inbox hourly",
    now: () => now, confirm: async (preview: SchedulePreview) => preview };
  const send = vi.fn().mockResolvedValueOnce(reply("create_review", { purpose: "Inbox", intervalMinutes: 60 }, "a"))
    .mockResolvedValueOnce(reply("finish", { ...final, evidence: ["e2"] }, "b"));
  await reviewChange(store, wake, send, { drive, review });
  await reviewChange(store, { ...wake, trigger: { id: "e2", text: "Other update" } }, send, { drive });
  const plugin = new SchedulePlugin("private", () => now, grant, store.load().schedules);
  expect(plugin.list()).toMatchObject([{ purpose: "Inbox", nextRun: now + 3600000 }]);
  await expect(reviewChange(store, wake, send, { drive, review })).rejects.toThrow("duplicate");
  expect(send).toHaveBeenCalledTimes(2);
});

it("keeps a pending review across schedule creation and withholds its note after a source is removed", async () => {
  let state = createWork();
  const store = { load: () => restoreWork(serializeWork(state)), commit: (_version: number, next: typeof state) => state = next };
  const now = Date.parse(wake.now);
  const grant = () => ({ owner: "private", revision: 1, action: "review-private-inbox" as const,
    minMinutes: 60, expiresAt: now + 86400000, maxRules: 1, runBudget: 10 });
  const review = { owner: "private", grant, instruction: "Review inbox hourly",
    now: () => now, confirm: async (preview: SchedulePreview) => preview };
  const wait = { outcome: "wait", revisit: "2027-01-03T11:00:00.000Z", note: "confidential",
    evidence: ["e", "m"], channel: "inbox" };
  const send = vi.fn().mockResolvedValueOnce(reply("finish", wait, "a"))
    .mockResolvedValueOnce(reply("create_review", { purpose: "Inbox", intervalMinutes: 60 }, "b"))
    .mockResolvedValueOnce(reply("finish", { ...final, evidence: ["e3"] }, "c"));
  await reviewChange(store, { ...wake, sources: { mail: [{ id: "m", text: "New update today" }] } }, send, { drive });
  const pending = store.load();
  expect(pending.waiting?.reason).toBe("confidential");
  await reviewChange(store, { ...wake, trigger: { id: "e2", text: review.instruction } }, send, { drive, review });
  expect(store.load().waiting).toEqual(pending.waiting);
  expect(store.load().evidence).toEqual(pending.evidence);
  await reviewChange(store, { ...wake, trigger: { id: "e3", text: "Other" }, sources: {} }, send, { drive });
  expect(send.mock.calls[2]![0]).not.toContain("confidential");
});

it("omits a previous suggestion after its source is revoked", async () => {
  let state = createWork();
  const store = { load: () => state, commit: (_version: number, next: typeof state) => state = next };
  const send = vi.fn().mockResolvedValueOnce(reply("finish", { ...final, note: "private text", evidence: ["e", "m"] }, "a"))
    .mockResolvedValueOnce(reply("finish", { ...final, evidence: ["e2"] }, "b"));
  await reviewChange(store, { ...wake, sources: { mail: [{ id: "m", text: "New update today" }] } }, send, { drive });
  await reviewChange(store, { ...wake, trigger: { id: "e2", text: "Other" }, sources: {} }, send, { drive });
  expect(send.mock.calls[1]![0]).not.toContain("private text");
});

it("does not commit a stale grant while the model is choosing a schedule", async () => {
  let state = createWork();
  const store = { load: () => state, commit: (_version: number, next: typeof state) => state = next };
  let revision = 1;
  const grant = () => ({ owner: "private", revision, action: "review-private-inbox" as const,
    minMinutes: 60, expiresAt: Date.parse(wake.now) + 86400000, maxRules: 1, runBudget: 10 });
  const review = { owner: "private", grant, instruction: "Review hourly" };
  const send = async () => {
    revision++;
    return reply("create_review", { purpose: "Inbox", intervalMinutes: 60 }, "a");
  };
  await expect(reviewChange(store, wake, send, { drive, review })).rejects.toThrow("revoked");
  expect(store.load().schedules).toBeUndefined();
});

function reopened(initial = createWork()) {
  let snapshot = serializeWork(initial);
  return {
    load: () => restoreWork(snapshot),
    commit(version: number, next: WorkState) {
      expect(restoreWork(snapshot).version).toBe(version);
      snapshot = serializeWork(next);
      return restoreWork(snapshot);
    },
  };
}

const suggestion = { ...final, outcome: "suggest", note: "Inspect the greenhouse." };
const opened = { ...wake, trigger: { id: "e", text: "Greenhouse alert" } };
const unrelated = { ...wake, trigger: { id: "news", text: "Newsletter" }, sources: { ...wake.sources, mail: [] } };
const silence = { ...final, outcome: "quiet", note: "Nothing to add.", evidence: ["news"] };
const correction = { ...wake, trigger: { id: "fixed", text: "Greenhouse issue fixed" } };
const withdrawal = { ...final, outcome: "withdraw", note: "Issue resolved.", evidence: ["fixed", "t"] };

function offered(body: string) {
  return JSON.parse(body).tools.find((t: { name: string }) => t.name === "finish").parameters.properties.outcome.enum;
}

it("keeps the original suggestion across quiet Pi wakes and withdraws it on correction after restart", async () => {
  const store = reopened();
  const send = vi.fn().mockResolvedValueOnce(reply("finish", suggestion, "1"))
    .mockResolvedValueOnce(reply("finish", silence, "2"))
    .mockResolvedValueOnce(reply("finish", withdrawal, "3"));
  await reviewChange(store, opened, send, { drive });
  const result = await reviewChange(store, unrelated, send, { drive });
  expect(result.decision).toEqual(silence);
  expect(store.load()).toMatchObject({ suggestion: suggestion.note, evidence: ["e", "t"], noteSources: ["tasks"] });
  expect(store.load().withdrawal).toBeUndefined();
  const restarted = reopened(store.load());
  await reviewChange(restarted, correction, send, { drive });
  expect(offered(send.mock.calls[0]![0])).not.toContain("withdraw");
  expect(offered(send.mock.calls[2]![0])).toContain("withdraw");
  expect(send.mock.calls[2]![0]).toContain(suggestion.note);
  expect(restarted.load()).toMatchObject({ withdrawal: withdrawal.note, evidence: ["fixed", "t"] });
  expect(restarted.load().suggestion).toBeUndefined();
});

it("does not offer or accept withdrawal for a pending wait, absent suggestion or non-Pi wake", async () => {
  for (const mode of ["wait", "absent", "nonPi"]) {
    const store = reopened();
    const send = vi.fn().mockResolvedValue(reply("finish", { ...withdrawal, evidence: ["fixed"] }, "2"));
    if (mode !== "absent") {
      const first = mode === "wait" ? { ...final, outcome: "wait", revisit: "2027-01-03T11:00:00.000Z" } : suggestion;
      await reviewChange(store, opened, async () => reply("finish", first, "1"), { drive });
    }
    await expect(reviewChange(store, correction, send, mode === "nonPi" ? undefined : { drive })).rejects.toThrow("invalid decision");
    expect(offered(send.mock.calls[0]![0])).not.toContain("withdraw");
    expect(store.load().withdrawal).toBeUndefined();
  }
});

it("validates the current evidence and forbids visible delivery, moves and revisits on withdrawal", async () => {
  const store = reopened();
  await reviewChange(store, opened, async () => reply("finish", suggestion, "1"), { drive });
  for (const [invalid, error] of [
    [{ evidence: ["t"] }, "invalid evidence"], [{ evidence: ["fixed", "e"] }, "invalid evidence"],
    [{ channel: "visible" }, "quiet hours"], [{ move: {} }, "invalid decision"],
    [{ revisit: "2027-01-03T11:00:00.000Z" }, "unexpected review"],
  ] as const) {
    const send = async () => reply("finish", { ...withdrawal, ...invalid }, "2");
    await expect(reviewChange(reopened(store.load()), correction, send, { drive })).rejects.toThrow(error);
  }
});

it("drops a quiet suggestion after source loss without disclosing it or offering withdrawal", async () => {
  for (const sources of [{}, { tasks: null }]) {
    const store = reopened();
    await reviewChange(store, opened, async () => reply("finish", suggestion, "1"), { drive });
    const send = vi.fn().mockResolvedValue(reply("finish", silence, "2"));
    await reviewChange(store, { ...unrelated, sources }, send, { drive });
    expect(send.mock.calls[0]![0]).not.toContain(suggestion.note);
    expect(offered(send.mock.calls[0]![0])).not.toContain("withdraw");
    expect(store.load().suggestion).toBeUndefined();
    expect(store.load().withdrawal).toBeUndefined();
  }
});

function pendingMove(): WorkState {
  const pending = updateWork(createWork({ id: "c", version: 1, start: 5 }), {
    triggerId: "e", version: 0, evidence: ["e", "c"], suggestion: "Move it?",
    move: { target: "c", start: 10, calendarVersion: 1 },
  });
  return { ...pending, noteSources: ["calendar"] };
}

it("never keeps a pending move through a quiet Pi wake", async () => {
  const pending = pendingMove();
  const store = reopened(pending);
  await reviewChange(store, { ...unrelated, sources: { calendar: [] } }, async () => reply("finish", silence, "2"), { drive });
  expect(store.load().pending).toBeUndefined();
  expect(store.load().suggestion).toBeUndefined();
  expect(() => approveMove(store.load(), { receipt: pending.pending!, approved: true }, 2)).toThrow("stale approval");
});

it("does not revive a pending move after a failed Pi wake", async () => {
  const pending = pendingMove();
  const store = reopened(pending);
  const sources = { calendar: [] };
  await expect(reviewChange(store, { ...correction, sources }, async () => { throw Error("offline"); }, { drive }))
    .rejects.toThrow("offline");
  const send = vi.fn().mockResolvedValue(reply("finish", silence, "2"));
  await reviewChange(store, { ...unrelated, sources }, send, { drive });
  expect(send.mock.calls[0]![0]).not.toContain("Move it?");
  expect(store.load().suggestion).toBeUndefined();
});

it("rejects withdrawal if a required source becomes unavailable during inference", async () => {
  const store = reopened();
  await reviewChange(store, opened, async () => reply("finish", suggestion, "1"), { drive });
  const input = structuredClone(correction);
  const send = async () => {
    input.sources.tasks = null;
    return reply("finish", withdrawal, "2");
  };
  await expect(reviewChange(store, input, send, { drive })).rejects.toThrow("revoked");
  expect(store.load().withdrawal).toBeUndefined();
});

it("does not revive a pending move after pause and resume", async () => {
  const store = reopened(pauseWork(pauseWork(pendingMove(), true), false));
  const send = vi.fn().mockResolvedValue(reply("finish", silence, "2"));
  await reviewChange(store, { ...unrelated, sources: { calendar: [] } }, send, { drive });
  expect(send.mock.calls[0]![0]).not.toContain("Move it?");
  expect(store.load().suggestion).toBeUndefined();
});

it("retains an authorized suggestion privately when a schedule request finishes quiet", async () => {
  const review = { owner: "private", instruction: "Review hourly", grant: () => ({
    owner: "private", revision: 1, action: "review-private-inbox" as const, minMinutes: 60,
    expiresAt: Date.parse(wake.now) + 86400000, maxRules: 1, runBudget: 10,
  }) };
  for (const available of [true, false]) {
    const store = reopened();
    await reviewChange(store, opened, async () => reply("finish", suggestion, "1"), { drive });
    const send = vi.fn().mockResolvedValue(reply("finish", silence, "2"));
    await reviewChange(store, { ...unrelated, sources: available ? wake.sources : {} }, send, { drive, review });
    expect(send.mock.calls[0]![0]).not.toContain(suggestion.note);
    expect(offered(send.mock.calls[0]![0])).not.toContain("withdraw");
    if (available) expect(store.load()).toMatchObject({ suggestion: suggestion.note, evidence: ["e", "t"], noteSources: ["tasks"] });
    else expect(store.load().suggestion).toBeUndefined();
  }
});
