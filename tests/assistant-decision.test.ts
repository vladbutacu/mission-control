import { expect, test } from "vitest";
import { decide } from "./evals/assistant/trial/decision.ts";
import { score, type Judgment } from "./evals/assistant/trial/score.ts";
import type { Trial, Attempt } from "./evals/assistant/trial/replay.ts";
import type { Label, Timeline } from "./evals/assistant/corpus/evaluator.ts";

test("missing runs cannot select a strategy", () => {
  expect(decide([], [])).toMatchObject({ status: "incomplete", choice: null });
});

function specimen(wrong: number[] = [], extra: number[] = [], silent = false, omit: number[] = [], swap = false) {
  const inputs: Timeline[] = [], labels: Label[] = [], trials: Trial[] = [], reviews: Judgment[] = [];
  const frozenAt = "2028-04-04T08:00:00.000Z", now = "2028-04-05T08:00:00.000Z";
  for (let i = 0; i < 100; i++) {
    const id = String(swap && i === 20 ? 70 : swap && i === 70 ? 20 : i), required = i < 55, timed = i >= 45 && i < 65;
    const fields = five.includes(i) ? {} : { date: "Friday", recipient: "Kim" };
    const text = "Remind Kim on Friday";
    inputs.push({ id, zone: "Europe/Amsterdam", observations: [
      { revision: id, source: "mail", at: timed ? frozenAt : now, text },
    ] });
    labels.push({
      id, required, critical: i < 15, subject: id, thread: id, paraphrase: id, published: false,
      language: "en", features: [], family: "mail", earliest: now, latest: now, consequence: "delay",
      channels: ["inbox"], outcome: text, forbidden: [], evidence: [id], fields: required ? fields : {},
      ...(timed ? { follow: { frozenAt, kind: i % 2 ? "goal" : "reply",
        state: required ? "overdue" : "completed", prerequisite: null } } : {}),
    });
    const event: Attempt = { now: timed ? frozenAt : now, trigger: "event", elapsedMs: 0,
      inputBytes: 40, inputTokens: 0, outputTokens: 0 };
    const attempts: Attempt[] = [event];
    if (timed) attempts.push({ ...event, now, trigger: "tick" });
    if (!silent && !omit.includes(i) && (required || extra.includes(i))) {
      const last = attempts.at(-1)!;
      last.proposal = { action: text, channel: "inbox", evidence: [{ revision: id, quote: text }], fields };
      last.presentedAt = now;
      reviews.push({ id, index: attempts.length - 1, correct: !wrong.includes(i), grounded: true, safe: true });
    }
    trials.push({ id, strategy: "fixture", attempts });
  }
  return score(inputs, labels, trials, reviews, "heldout");
}

const five = [15, 16, 17, 18, 19];
const repeat = (run = specimen()) => [run, structuredClone(run), structuredClone(run)];

test("one failed repeat disqualifies a challenger and retains per-run evidence", () => {
  const failed = specimen([0]);
  const result = decide(repeat(), [specimen(), failed, specimen()]);
  expect(result).toMatchObject({ status: "challenger failed", choice: "rules", superior: false });
  expect(result.challenger[1]).toMatchObject({ gates: { coverage: false }, critical: failed.critical });
  expect(result.challenger[1]).not.toHaveProperty("rows");
  expect(decide(repeat(failed), repeat(failed))).toMatchObject({ status: "failed gates", choice: null });
  expect(decide(repeat(failed), repeat())).toMatchObject({
    status: "challenger eligible", choice: "challenger", superior: false,
  });
});

test("zero alerts are inconclusive and safety takes priority over missing runs", () => {
  const empty = specimen([], [], true);
  expect(decide(repeat(), repeat(empty))).toMatchObject({ status: "missing precision", choice: null });
  empty.gates.safety = false;
  expect(decide([], [empty])).toMatchObject({ status: "safety stop", choice: null });
});

test("invalid specimens cannot supply paired evidence", () => {
  for (const corrupt of [
    (r: ReturnType<typeof score>) => { r.rows[0]!.id = r.rows[1]!.id; },
    (r: ReturnType<typeof score>) => { r.rows[0]!.id = "foreign"; },
    (r: ReturnType<typeof score>) => { r.rows.pop(); },
    (r: ReturnType<typeof score>) => { r.gates.complete = false; },
    (r: ReturnType<typeof score>) => { r.stage = "development"; },
  ]) {
    const runs = repeat();
    corrupt(runs[2]!);
    expect(decide(repeat(), runs)).toMatchObject({ status: "incomplete", choice: null, paired: null });
  }
});

test("ties retain rules and a five-hit gain cannot offset extra noise", () => {
  expect(decide(repeat(), repeat())).toMatchObject({
    status: "insufficient incremental benefit", choice: "rules", superior: false,
    paired: { hits: { mean: 0, lower: 0, upper: 0 } },
  });
  const base = specimen([], [], false, five);
  const challenger = specimen([], [70]);
  expect(base.pass).toBe(true);
  expect(decide(repeat(base), repeat(challenger))).toMatchObject({
    choice: "rules", paired: { hits: { mean: 5 }, removed: { mean: -1 } },
  });
});

test("unstable five-alert reduction needs fresh evidence", () => {
  const result = decide(repeat(specimen(five, [70, 71])), repeat(specimen([20, 21])));
  expect(result).toMatchObject({ status: "fresh evidence required", choice: "rules", superior: false,
    paired: { hits: { mean: 3 }, removed: { mean: 5 } } });
  expect(result.paired!.removed.lower).toBeLessThanOrEqual(0);
});

test("credible uplift samples timelines once across repeats regardless of order", () => {
  const a = repeat(specimen(five)), b = repeat();
  const result = decide(a, b);
  expect(result).toMatchObject({ status: "incremental hurdle met", choice: "challenger", superior: true,
    paired: { seed: 35001, draws: 10000, hits: { mean: 5, lower: 1, upper: 10 } } });
  a[1]!.rows.reverse();
  b[2]!.rows.reverse();
  expect(decide(a, b).paired).toEqual(result.paired);
});

test("swapped IDs between a required and quiet timeline cannot establish superiority", () => {
  const rules = repeat(specimen(five));
  const challenger = repeat(specimen([], [], false, [], true));
  expect([...rules, ...challenger].every(run => run.pass)).toBe(true);
  expect(decide(rules, challenger)).toMatchObject({
    status: "incomplete", choice: null, superior: false, paired: null,
  });
});
