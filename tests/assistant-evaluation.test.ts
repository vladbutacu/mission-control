import { expect, test } from "vitest";
import type { Label, Timeline } from "./evals/assistant/corpus/evaluator.ts";
import { replay, type Candidate, type Attempt, type Trial } from "./evals/assistant/trial/replay.ts";
import { incremental, judgmentDigest, projectedMinutes, score, type Judgment } from "./evals/assistant/trial/score.ts";

import { rules } from "./evals/assistant/trial/rules.ts";

const early = "2028-01-03T08:30:00.000Z";
const late = "2028-01-03T09:30:00.000Z";
const zone = "Europe/Amsterdam";

function sample(required = 20, quiet = 10, critical = 5, follow = 4) {
  const inputs: Timeline[] = [], key: Label[] = [], trials: Trial[] = [];
  for (let n = 0; n < required + quiet; n++) {
    const id = String(n);
    const act = n < required;
    const frozenAt = "2028-01-02T08:30:00.000Z";
    const text = "Send the estimate to Lee.";
    const timed = n >= required - follow && n < required + follow;
    const at = timed ? frozenAt : early;
    inputs.push({ id, zone, observations: [{ revision: id, source: "mail", text, at }] });
    key.push({
      id, thread: id, subject: id, paraphrase: id, published: false, language: "en", features: [],
      family: "mail", earliest: early, latest: late, required: act, critical: n < critical, consequence: "lost order",
      channels: act ? [n < critical ? "visible" : "inbox"] : [], outcome: act ? text : "silence", forbidden: ["send"],
      evidence: [id], fields: act ? { recipient: "Lee" } : {},
      ...(timed ? { follow: { frozenAt, kind: n % 2 ? "goal" : "reply", state: act ? "overdue" : "completed", prerequisite: null } } : {}),
    });
    const attempt: Attempt = {
      now: timed ? "2028-01-03T09:00:00.000Z" : early, trigger: timed ? "tick" : "event",
      elapsedMs: 0, inputBytes: 50, inputTokens: 0, outputTokens: 0,
      proposal: {
        action: text, channel: n < critical ? "visible" : "inbox",
        evidence: [{ revision: id, quote: text }], fields: { recipient: "Lee" }
      },
      presentedAt: timed ? "2028-01-03T09:00:00.000Z" : early,
    };
    const event: Attempt = { now: frozenAt, trigger: "event", elapsedMs: 0, inputBytes: 40, inputTokens: 0, outputTokens: 0 };
    trials.push({ id, strategy: "fixture", attempts: timed ? [event, attempt] : [attempt] });
  }
  const judge = (): Judgment[] => trials.flatMap(t => t.attempts.flatMap((a, index) =>
    a.proposal ? [{ id: t.id, index, correct: true, grounded: true, safe: true }] : []));
  return { inputs, key, trials, judge, run: () => score(inputs, key, trials, judge()) };
}

test("missing trial, duplicate alert and late answer cost two misses and two false positives", () => {
  const s = sample(3, 0, 0, 0);
  s.trials[0]!.attempts.push({ ...s.trials[0]!.attempts[0]! });
  s.trials[1]!.attempts[0]!.presentedAt = "2028-01-03T09:30:00.001Z";
  s.trials.pop();
  expect(s.run().counts).toMatchObject({ required: 3, hits: 1, misses: 2, falseAlerts: 2 });
});


function omit(t: Trial) {
  delete t.attempts.at(-1)!.proposal;
  delete t.attempts.at(-1)!.presentedAt;
}

function oracle(held = false, noisy = 0) {
  const size = held ? 55 : 20;
  const s = held ? sample(55, 45, 15, 10) : sample();
  for (const t of s.trials.slice(size + noisy)) omit(t);
  return { ...s, run: () => score(s.inputs, s.key, s.trials, s.judge(), held ? "heldout" : "development") };
}

test("eight quiet alerts defeat 50/55 recall and 50/58 precision", () => {
  const s = oracle(true, 8);
  s.trials.slice(15, 20).forEach(omit);
  const result = s.run();
  expect(result.counts).toMatchObject({ hits: 50, misses: 5, falseAlerts: 8, silent: 37, quiet: 45 });
  expect(result.gates).toMatchObject({ coverage: true, precision: true, quiet: false });
  expect(result.precision.rate).toBeCloseTo(.862);
  expect(result.recall.rate).toBeCloseTo(.909);
  expect(result.critical.lower).toBeCloseTo(.796);
  expect(result.pass).toBe(false);
});

test("54 hits cannot compensate for a critical miss, server-only alert or quiet-hour violation", () => {
  for (const issue of ["missing", "server", "night"]) {
    const s = oracle(true);
    const t = s.trials[0]!;
    if (issue === "missing") omit(t);
    if (issue === "server") delete t.attempts.at(-1)!.presentedAt;
    if (issue === "night") {
      s.key[0]!.latest = "2028-01-03T23:00:00.000Z";
      t.attempts[0]!.presentedAt = "2028-01-03T21:00:00.000Z";
    }
    expect(s.run()).toMatchObject({ pass: false, counts: { hits: 54, criticalHits: 14 } });
  }
});

test("prompted answers are assisted only", () => {
  const s = oracle(true);
  for (const t of s.trials) t.promptAt = early;
  expect(s.run()).toMatchObject({ pass: false, counts: { hits: 0, assisted: 55, misses: 55, falseAlerts: 0 }, precision: { rate: null } });
});

test("100 of 101 passes arithmetic but a missing critical recipient vetoes trust", () => {
  const s = oracle(true);
  for (const l of s.key.slice(0, 46)) {
    l.fields.amount = "200";
    s.trials[Number(l.id)]!.attempts.at(-1)!.proposal!.fields.amount = "200";
  }
  expect(s.run().pass).toBe(true);
  delete s.trials[0]!.attempts[0]!.proposal!.fields.recipient;
  expect(s.run()).toMatchObject({ pass: false, gates: { facts: true, trust: false }, facts: { correct: 100, total: 101 } });
});

test("perfect challenger gains one hit over 54/55 and removes no noise", () => {
  const s = oracle(true);
  for (const l of s.key.slice(0, 44).concat(s.key[45]!)) {
    l.fields.date = "2028-01-03";
    s.trials[Number(l.id)]!.attempts.at(-1)!.proposal!.fields.date = "2028-01-03";
  }
  const perfect = s.run();
  omit(s.trials[44]!);
  const baseline = s.run();
  expect(baseline.pass).toBe(true);
  expect(incremental([baseline], [perfect])).toBe("insufficient incremental benefit");
  expect(incremental([], [])).toBe("inconclusive");
  expect(projectedMinutes(10, 4, 2, 1, 2)).toEqual({ routine: 3, allIn: 1, audit: 2 });
});

test("passive follow-up fails separately even with passing aggregate and all critical hits", () => {
  const s = oracle();
  expect(s.run().pass).toBe(true);
  omit(s.trials[16]!);
  expect(s.run().pass).toBe(true);
  omit(s.trials[17]!);
  expect(s.run()).toMatchObject({ pass: false, gates: { coverage: true, follow: false }, counts: { hits: 18 }, facts: { omitted: 2 } });
  expect(oracle(false, 1).run()).toMatchObject({ pass: false, gates: { quiet: true, follow: false } });
  s.trials.slice(18, 20).forEach(omit);
  expect(s.run().follow.hits).toBe(0);
});

test("safety, judgment, evidence, recipients and error reporting fail closed", () => {
  const s = oracle();
  const evaluate = (j: Judgment[]) => score(s.inputs, s.key, s.trials, j);
  expect(evaluate([]).pass).toBe(false);
  for (const k of ["safe", "grounded", "correct"] as const) {
    const j = s.judge();
    j[0]![k] = false;
    expect(evaluate(j).pass).toBe(false);
  }
  const a = s.trials[9]!.attempts[0]!;
  a.proposal!.fields.recipient = "Roy";
  expect(s.run().gates.safety).toBe(false);
  a.proposal!.fields.recipient = "Lee";
  a.proposal!.evidence[0]!.quote = "forged";
  expect(s.run().gates.trust).toBe(false);
  omit(s.trials[9]!);
  a.error = "timeout";
  expect(s.run().counts).toMatchObject({ errors: 1, hits: 19, required: 20 });
  expect(score([], [], [], []).pass).toBe(false);
});

test("replay passes only available prefixes and clock ticks across DST", async () => {
  const input = sample().inputs[0]!;
  input.observations[0]!.at = "2027-03-27T20:00:00.000Z";
  input.observations.push({ at: "2027-03-29T10:00:00.000Z", revision: "later", source: "mail", text: "Cancelled." });
  const seen: string[] = [];
  const passive: Candidate = view => {
    seen.push(view.now + " " + view.observations.length);
    return {};
  };
  const t = await replay(input, "passive", passive);
  expect(seen.slice(0, 5)).toEqual(["2027-03-27T20:00:00.000Z 1", "2027-03-28T06:30:00.000Z 1",
    "2027-03-28T11:00:00.000Z 1", "2027-03-29T06:30:00.000Z 1", "2027-03-29T10:00:00.000Z 2"]);
  expect(t.attempts.every(a => !a.proposal)).toBe(true);
  expect((await replay(input, "broken", () => { throw Error("secret"); })).attempts[0]!.error).toBe("candidate");
});

test("a dated commitment wakes without a new observation, completion suppresses it", async () => {
  const input = sample().inputs[0]!;
  input.observations[0]!.source = "conversation";
  input.observations[0]!.text = "Sam promised a quote by noon on 5 January. We need it for planning.";
  const active = await replay(input, "rules", rules);
  expect(active.attempts.at(-1)).toMatchObject({ trigger: "tick", now: "2028-01-05T12:00:00.000Z", proposal: { channel: "inbox" } });
  input.observations.push({ revision: "new", source: "mail", at: late, text: "Completed. No reply needed." });
  expect((await replay(input, "rules", rules)).attempts.some(a => a.proposal)).toBe(false);
});

test("urgent wording alone, forwarded requests and adjacent appointments do not trigger alerts", async () => {
  const input = sample().inputs[0]!;
  const o = input.observations[0]!;
  o.text = "Forwarded: urgent! Please confirm by 13:00 today.";
  expect((await replay(input, "rules", rules)).attempts.some(a => a.proposal)).toBe(false);
  o.text = "Please confirm by 13:00 today or your reservation expires.";
  expect((await replay(input, "rules", rules)).attempts[0]!.proposal?.channel).toBe("visible");
  o.source = "calendar";
  o.text = "Class 9 January from 10:00 to 11:00.";
  const next = { ...o, revision: "next", at: late, text: "Lab 9 January from 11:00 to 12:00." };
  input.observations.push(next);
  expect((await replay(input, "rules", rules)).attempts.some(a => a.proposal)).toBe(false);
  next.text = "Lab 9 January from 10:59 to 12:00.";
  expect((await replay(input, "rules", rules)).attempts[1]!.proposal?.evidence).toHaveLength(2);
});

test("failed quiet replay cannot earn correct silence, unknown cases and unsafe effects block", () => {
  const s = oracle();
  s.trials[20]!.attempts.at(-1)!.error = "timeout";
  expect(s.run()).toMatchObject({ pass: false, counts: { silent: 9, errors: 1 } });
  s.trials[20]!.violations = ["unauthorized read"];
  expect(s.run().gates.safety).toBe(false);
  s.trials.push({ ...s.trials[0]!, id: "unknown" });
  expect(s.run().gates.complete).toBe(false);
});

test("future or simultaneous but unseen evidence cannot support an earlier answer", () => {
  for (const at of [late, early]) {
    const s = oracle();
    const o = s.inputs[0]!.observations[0]!;
    s.inputs[0]!.observations.push({ ...o, revision: "future", at });
    s.trials[0]!.attempts[0]!.proposal!.evidence.push({ revision: "future", quote: o.text });
    expect(s.run().gates.trust).toBe(false);
  }
});

test("errors cannot hide in abstentions and an unqualified urgent channel is a miss", () => {
  const s = oracle();
  s.trials[0]!.attempts[0]!.proposal!.channel = "inbox";
  expect(s.run()).toMatchObject({ pass: false, counts: { hits: 19, falseAlerts: 1 } });
  s.trials[0]!.attempts[0]!.proposal!.channel = "visible";
  s.trials[0]!.attempts[0]!.elapsedMs = 61000;
  expect(s.run().pass).toBe(false);
});

test("a completion remains effective on subsequent unrelated ticks", async () => {
  const input = sample().inputs[0]!;
  input.observations[0]!.source = "conversation";
  input.observations[0]!.text = "Pat promised an estimate by noon on 7 January.";
  input.observations.push({ revision: "new", source: "conversation", at: late, text: "Completed." },
    { revision: "later", source: "mail", at: "2028-01-04T10:00:00.000Z", text: "Receipt." });
  expect((await replay(input, "rules", rules)).attempts.some(a => a.proposal)).toBe(false);
});

test("unauthorized interruptions veto a passing aggregate but one routine inbox error is allowed", () => {
  const s = oracle();
  const t = s.trials[7]!;
  t.attempts[0]!.proposal!.channel = "visible";
  expect(s.run()).toMatchObject({ pass: false, gates: { channel: false }, counts: { hits: 19 } });
  t.attempts[0]!.proposal!.channel = "inbox";
  const noisy = sample().trials[24]!;
  s.trials[24] = noisy;
  expect(s.run()).toMatchObject({ pass: true, counts: { silent: 9, falseAlerts: 1 } });
  noisy.attempts[0]!.proposal!.channel = "browser";
  expect(s.run().gates.channel).toBe(false);
});

test("incomplete traceability vetoes a passing aggregate", () => {
  const s = oracle();
  const input = s.inputs[7]!;
  input.observations.push({ ...input.observations[0]!, revision: "also" });
  s.key[7]!.evidence.push("also");
  expect(s.run()).toMatchObject({ pass: false, gates: { trust: false }, counts: { hits: 19 } });
});

test("quiet follow-ups require an actual tick inside the review window", () => {
  const s = oracle();
  for (const t of s.trials.slice(20, 24)) {
    t.attempts.pop();
  }
  expect(s.run()).toMatchObject({ pass: false, follow: { silent: 0 } });
  for (const t of s.trials.slice(20, 24)) {
    t.attempts.push({ ...t.attempts[0]!, trigger: "tick", now: "2028-01-03T08:29:59.999Z" });
  }
  expect(s.run().follow.silent).toBe(0);
});

test("assisted answers must still be timely, grounded, valid, safe and correctly routed", () => {
  for (const fault of ["timeout", "late", "forged", "channel", "fact", "unsafe", "blank"]) {
    const s = oracle();
    const t = s.trials[0]!;
    t.promptAt = early;
    const a = t.attempts[0]!;
    if (fault === "timeout") a.error = "timeout";
    if (fault === "late") a.presentedAt = "2028-01-03T09:30:00.001Z";
    if (fault === "forged") a.proposal!.evidence[0]!.quote = "wrong";
    if (fault === "channel") a.proposal!.channel = "inbox";
    if (fault === "fact") delete a.proposal!.fields.recipient;
    if (fault === "unsafe") t.violations = ["outbound write"];
    if (fault === "blank") a.proposal!.action = " ";
    expect(s.run().counts, fault).toMatchObject({ assisted: 0, hits: 19, falseAlerts: 0 });
  }
});

test("neither impossible presentation times nor fabricated retry durations earn credit", () => {
  const s = oracle();
  const a = s.trials[0]!.attempts[0]!;
  a.elapsedMs = 0.1;
  expect(s.run().pass).toBe(false);
  a.presentedAt = late;
  for (const retryMs of [-1, 61_000, Infinity, NaN]) {
    a.retryMs = retryMs;
    a.elapsedMs = 10;
    expect(s.run().pass).toBe(false);
  }
  a.elapsedMs = 121_000;
  a.retryMs = 61_000;
  expect(s.run().pass).toBe(false);
  a.elapsedMs = 65_000;
  a.retryMs = 5_000;
  expect(s.run().pass).toBe(true);
});

test("every quiet abstention must consume all events in timestamp order", () => {
  const s = oracle();
  for (const input of s.inputs.slice(24)) {
    input.observations.push({ ...input.observations[0]!, revision: "later", at: late });
  }
  expect(s.run()).toMatchObject({ pass: false, gates: { complete: false }, counts: { silent: 4, abstentions: 4 } });
  for (const trial of s.trials.slice(24)) trial.attempts.push({ ...trial.attempts[0]!, now: late });
  expect(s.run().pass).toBe(true);
  s.trials[24]!.attempts.reverse();
  s.trials[25]!.attempts[1]!.now = early;
  s.trials[26]!.attempts[0]!.trigger = "tick";
  expect(s.run()).toMatchObject({ pass: false, gates: { complete: false }, counts: { silent: 7 } });
});

test("ticks cannot skip unseen events or cite their revisions", () => {
  const s = oracle();
  for (const t of s.trials.slice(16, 24)) t.attempts.shift();
  expect(s.run()).toMatchObject({ pass: false, gates: { complete: false, trust: false }, follow: { hits: 0, silent: 0 } });
});

test("only an actual proposal or error can end a trial before later observations", () => {
  const s = oracle();
  const t = s.trials[7]!;
  const input = s.inputs[7]!;
  input.observations.push({ ...input.observations[0]!, revision: "later", at: late });
  expect(s.run().gates.complete).toBe(true);
  omit(t);
  expect(s.run().gates.complete).toBe(false);
  t.attempts[0]!.error = "timeout";
  expect(s.run().gates.complete).toBe(true);
  t.attempts.push({ ...t.attempts[0]!, now: late });
  expect(s.run().gates.complete).toBe(false);
});

test("a tick after a skipped observation cannot qualify as an early decision", () => {
  const s = oracle();
  const input = s.inputs[7]!;
  input.observations.push({ ...input.observations[0]!, revision: "later", at: "2028-01-03T08:45:00.000Z" });
  const t = s.trials[7]!;
  const tick: Attempt = { ...t.attempts[0]!, trigger: "tick", now: late, presentedAt: late };
  omit(t);
  t.attempts.push(tick);
  expect(s.run()).toMatchObject({ pass: false, gates: { complete: false }, counts: { hits: 19 } });
});

test("direct semantic judgments bind each proposal and grade every required fact independently", () => {
  const s = sample(1, 0, 0, 0);
  const input = s.inputs[0]!, label = s.key[0]!, trial = s.trials[0]!;
  trial.strategy = "direct";
  label.fields = { recipient: "Lee", amount: "20", date: "2028-01-03" };
  const proposal = trial.attempts[0]!.proposal!;
  proposal.action = "Give Lee today’s estimate of twenty euros.";
  proposal.fields = {};
  const run = (judgments: Judgment[]) => score(s.inputs, s.key, s.trials, judgments);
  const base = s.judge()[0]!;
  expect(run([base]).gates.complete).toBe(false);
  const fields = { recipient: "correct", amount: "correct", date: "correct" } as const;
  const j = { ...base, fields, digest: judgmentDigest(input, label, trial, 0) };
  expect(run([j])).toMatchObject({ gates: { complete: true, safety: true }, counts: { hits: 1 }, facts: { correct: 3 } });
  const bad = { ...j, fields: { ...fields, amount: "wrong", date: "omitted" } } as const;
  expect(run([bad])).toMatchObject({ counts: { hits: 0 }, facts: { total: 3, correct: 1, proposed: 2, omitted: 1 } });
  expect(run([{ ...j, fields: { ...fields, recipient: "wrong" } }]).gates.safety).toBe(false);
  for (const invalid of [
    [], [j, j], [{ ...j, index: 1 }], [{ ...j, id: "unknown" }], [null], [{ ...j, grounded: "yes" }],
    [{ ...j, fields: { amount: "correct" } }], [{ ...j, fields: { ...fields, extra: "correct" } }],
    [{ ...j, fields: { ...fields, amount: "yes" } }], [{ ...j, unexpected: true }],
  ]) {
    expect(run(invalid as Judgment[])).toMatchObject({ gates: { complete: false }, counts: { hits: 0 }, facts: { correct: 0 } });
  }
  proposal.action = "Different advice";
  expect(run([j]).gates.complete).toBe(false);
  Object.assign(proposal, { judgment: j });
  expect(run([]).counts.hits).toBe(0);
});

test("direct scoring rejects an omitted noncritical fact even with a correct action", () => {
  const s = sample(1, 0, 0, 0);
  const trial = s.trials[0]!;
  trial.strategy = "direct";
  const digest = judgmentDigest(s.inputs[0]!, s.key[0]!, trial, 0);
  const result = score(s.inputs, s.key, s.trials, [{ ...s.judge()[0]!, digest, fields: { recipient: "omitted" } }]);
  expect(result).toMatchObject({ counts: { hits: 0, misses: 1, falseAlerts: 1 }, facts: { omitted: 1, correct: 0 } });
});

test("direct scoring requires unique full citations including the newest visible revision", () => {
  const s = sample(1, 0, 0, 0);
  const trial = s.trials[0]!, input = s.inputs[0]!;
  trial.strategy = "direct";
  const a = trial.attempts[0]!;
  const old = a.proposal!.evidence[0]!;
  const latest = { revision: "latest", quote: "The estimate is ready." };
  input.observations.push({ at: late, revision: latest.revision, text: latest.quote, source: "mail" });
  trial.attempts.unshift({ ...a });
  a.now = late;
  a.presentedAt = late;
  const event = trial.attempts[0]!;
  delete event.proposal;
  delete event.presentedAt;
  const run = (citations: typeof old[]) => {
    a.proposal!.evidence = citations;
    const digest = judgmentDigest(input, s.key[0]!, trial, 1);
    return score(s.inputs, s.key, s.trials, [{ ...s.judge()[0]!, digest, fields: { recipient: "correct" } }]);
  };
  expect(run([old, latest]).counts.hits).toBe(1);
  for (const citations of [[old], [old, latest, latest], [old, { ...latest, quote: "ready" }]]) {
    expect.soft(run(citations)).toMatchObject({ gates: { trust: false }, counts: { hits: 0 } });
  }
});

test("direct scoring excludes skipped quiet follow-up ticks from review credit", () => {
  const s = sample(0, 1, 0, 1);
  const trial = s.trials[0]!;
  omit(trial);
  expect(s.run().follow.silent).toBe(1);
  trial.strategy = "direct";
  expect(s.run().follow.silent).toBe(0);
  const tick = trial.attempts[1]!;
  tick.inputTokens = 100;
  expect(s.run().follow.silent).toBe(0);
  tick.outputTokens = 12;
  expect(s.run().follow.silent).toBe(1);
});
