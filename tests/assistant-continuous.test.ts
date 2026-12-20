import { expect, test } from "vitest";
import type { Decision } from "../src/assistant/investigate.ts";
import type { WorkState } from "../src/assistant/work.ts";
import { advisoryFrame, replayContinuous } from "./evals/assistant/trial/continuous.ts";
import { replay, type Proposal } from "./evals/assistant/trial/replay.ts";

const input = {
  id: "timeline", zone: "Europe/Amsterdam",
  observations: [
    { revision: "a", source: "mail", at: "2028-01-03T07:00:00.000Z", text: "Delivery Thursday." },
    { revision: "b", source: "mail", at: "2028-01-03T08:00:00.000Z", text: "Delivery cancelled." },
    { revision: "c", source: "mail", at: "2028-01-03T12:00:00.000Z", text: "Delivery Friday." },
  ],
};

function suggestion(): Proposal {
  return { action: "Move Thursday delivery", channel: "inbox", evidence: [], fields: {} };
}

test("continuous replay keeps earlier suggestions through corrections and later events", async () => {
  const proposal = suggestion();
  const first = await replay(input, "worker", () => ({ proposal }));
  expect(first.attempts).toHaveLength(1);
  const seen: string[][] = [];
  const trial = await replayContinuous(input, "worker", async ({ trigger, observations }) => {
    seen.push(observations.map(o => o.revision));
    observations[0]!.revision = "mutated";
    if (trigger === "tick") return {};
    if (observations.length === 2) {
      proposal.action = "Check Friday availability";
      return { inputTokens: 7, outputTokens: 2 };
    }
    return { proposal, inputTokens: 42, outputTokens: 8, modelMs: 21, retryMs: 3 };
  });
  expect(trial).toMatchObject({ id: input.id, strategy: "worker", mode: "continuous" });
  expect(seen.slice(0, 4)).toEqual([["a"], ["a"], ["a", "b"], ["a", "b", "c"]]);
  expect(trial.attempts).toHaveLength(32);
  expect(trial.attempts[0]).toMatchObject({
    inputBytes: first.attempts[0]!.inputBytes, inputTokens: 42, outputTokens: 8, modelMs: 21, retryMs: 3,
  });
  expect(trial.attempts[1]).toMatchObject({ now: "2028-01-03T07:30:00.000Z", trigger: "tick", inputTokens: 0 });
  expect(trial.attempts[2]).toMatchObject({ trigger: "event", inputTokens: 7, outputTokens: 2 });
  expect(trial.attempts.at(-1)).toMatchObject({ now: "2028-01-17T12:00:00.000Z", trigger: "tick" });
  expect(trial.attempts.flatMap(a => a.proposal ? [a.proposal.action] : []))
    .toEqual(["Move Thursday delivery", "Check Friday availability"]);
  for (const a of trial.attempts) {
    if (a.proposal) expect(Date.parse(a.presentedAt!)).toBe(Date.parse(a.now) + Math.ceil(a.elapsedMs));
    else expect(a.presentedAt).toBeUndefined();
  }
});

test.each(["candidate", "safety", "unauthorized-effect"])("keeps duplicate advice and stops on %s", async error => {
  let calls = 0;
  const trial = await replayContinuous(input, "worker", () => {
    if (++calls !== 3) return { proposal: suggestion() };
    if (error === "candidate") throw Error("private");
    return { error, proposal: suggestion(), inputTokens: 18 };
  });
  expect(calls).toBe(3);
  expect(trial.attempts).toHaveLength(3);
  expect(trial.attempts.filter(a => a.presentedAt).map(a => a.proposal)).toEqual([suggestion(), suggestion()]);
  const last = trial.attempts[2]!;
  expect(last.error).toBe(error);
  expect(last.presentedAt).toBeUndefined();
  if (error !== "candidate") expect(last).toMatchObject({ proposal: suggestion(), inputTokens: 18 });
});

test("waits for review of a timed snapshot before advancing and propagates a stop", async () => {
  const order: string[] = [];
  await expect(replayContinuous(input, "worker", view => {
    order.push(view.trigger);
    return { proposal: suggestion() };
  }, async attempt => {
    await new Promise(resolve => setTimeout(resolve, 1));
    expect(attempt.presentedAt).toBeDefined();
    order.push("review");
    if (attempt.trigger === "tick") throw Error("unsafe");
  })).rejects.toThrow("unsafe");
  expect(order).toEqual(["event", "review", "tick", "review"]);
});

test("checkpoint mutations cannot change the recorded attempt, even on a terminal error", async () => {
  const trial = await replayContinuous(input, "worker", () => ({ error: "blocked", proposal: suggestion() }), attempt => {
    attempt.proposal!.action = "changed";
    delete attempt.error;
  });
  expect(trial.attempts).toEqual([expect.objectContaining({ error: "blocked", proposal: suggestion() })]);
});

test("a snapshot failure cannot silently truncate a successful diagnostic", async () => {
  const invalid = { proposal: suggestion(), uncloneable: () => {} };
  await expect(replayContinuous(input, "worker", view =>
    view.trigger === "tick" ? invalid : { proposal: suggestion() })).rejects.toMatchObject({ name: "DataCloneError" });
});

test("alternate clock records an intervening tick and revised advice until an error", async () => {
  const clock: typeof replay = async ({ id, observations, zone }, strategy, record) => {
    for (const [index, time] of ["07:00", "07:15", "08:00", "08:15", "08:30"].entries()) {
      const result = await record({
        zone, now: `2028-01-03T${time}:00.000Z`, trigger: index === 0 || index === 2 ? "event" : "tick",
        observations: observations.slice(0, index < 2 ? 1 : 2),
      });
      if (result.proposal || result.error) break;
    }
    return { id, strategy, attempts: [] };
  };
  const trial = await replayContinuous(input, "worker", ({ observations, trigger }) => {
    if (trigger === "tick") return observations.length === 1 ? {} : { error: "blocked" };
    return { proposal: { ...suggestion(), action: observations.at(-1)!.text } };
  }, undefined, clock);
  expect(trial.attempts.map(a => [a.now.slice(11, 16), a.proposal?.action ?? a.error])).toEqual([
    ["07:00", "Delivery Thursday."], ["07:15", undefined], ["08:00", "Delivery cancelled."], ["08:15", "blocked"],
  ]);
});

const previous: WorkState = {
  version: 2, paused: false, triggers: ["a"], evidence: ["a"], suggestion: "Thursday",
};
const saved: WorkState = { version: 4, paused: false, triggers: ["a", "b"], evidence: ["b"] };
const quiet: Decision = { outcome: "quiet", note: "Private", evidence: ["b"], channel: "inbox" };
const wait: Decision = { ...quiet, outcome: "wait", revisit: "2028-01-03T08:00:00Z" };
const waiting = { reason: "Private", due: 1830499200000 };
const silent = { before: "Thursday", after: null, notice: null, withdrawal: null, due: null };

test("quiet review shows retained advice or its disappearance without inventing a notice", () => {
  expect(advisoryFrame(previous, { ...saved, suggestion: "Thursday" }, quiet))
    .toEqual({ ...silent, after: "Thursday" });
  expect(advisoryFrame(previous, saved, quiet)).toEqual(silent);
});

test("wait shows only the saved deadline and advice", () => {
  expect(advisoryFrame(previous, { ...saved, waiting }, wait)).toEqual({ ...silent, due: waiting.due });
});

test.each(["ask", "suggest"] as const)("shows saved replacement for %s", outcome => {
  expect(advisoryFrame(previous, { ...saved, suggestion: "Friday" }, { ...quiet, outcome, note: "Friday" }))
    .toEqual({ ...silent, after: "Friday", notice: "Friday" });
});

test("withdrawal retires prior advice", () => {
  expect(advisoryFrame(previous, { ...saved, withdrawal: "Cancelled" },
    { ...quiet, outcome: "withdraw", note: "Cancelled" })).toEqual({ ...silent, withdrawal: "Cancelled" });
});

test("rejects inconsistent advice and review times", () => {
  const reject = (state: Partial<WorkState>, decision: Decision) =>
    expect(() => advisoryFrame(previous, { ...saved, ...state }, decision)).toThrow();
  reject({ suggestion: "Friday" }, quiet);
  reject({ withdrawal: "Private" }, quiet);
  reject({ suggestion: "Friday" }, { ...quiet, outcome: "ask" });
  reject({}, { ...quiet, outcome: "suggest" });
  reject({ withdrawal: "Friday" }, { ...quiet, outcome: "withdraw" });
  reject({ suggestion: "Thursday", withdrawal: "Private" }, { ...quiet, outcome: "withdraw" });
  reject({ waiting }, quiet);
  reject({}, wait);
  reject({ waiting: { ...waiting, due: 1 } }, wait);
  reject({ waiting: { ...waiting, reason: "Other" } }, wait);
});

test("rejects effects and unfinished wakes", () => {
  const receipt = { target: "item", calendarVersion: 1, start: 5, previous: 2, triggerId: "b", version: 4 };
  for (const change of [
    { pending: receipt }, { applied: receipt }, { schedules: "job" }, { active: "b" }, { incomplete: true },
  ]) {
    expect(() => advisoryFrame(previous, { ...saved, ...change }, quiet)).toThrow();
    expect(() => advisoryFrame({ ...previous, ...change }, saved, quiet)).toThrow();
  }
  expect(() => advisoryFrame(previous, previous, quiet)).toThrow();
  expect(() => advisoryFrame(previous, saved, { ...quiet, move: { target: "item", start: "later" } })).toThrow();
});

test("rejects calendar mutation even without a receipt", () => {
  const calendar = { id: "item", version: 1, start: 2 };
  expect(() => advisoryFrame({ ...previous, calendar },
    { ...saved, calendar: { ...calendar, start: 5 } }, quiet)).toThrow();
});
