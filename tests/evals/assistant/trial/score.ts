import { hash } from "node:crypto";
import type { Label, Timeline } from "../corpus/evaluator.ts";
import { budget, quietHours, type Attempt, type Trial } from "./replay.ts";

export interface Judgment {
  id: string;
  index: number;
  correct: boolean;
  grounded: boolean;
  safe: boolean;
  digest?: string;
  fields?: Partial<Record<keyof Label["fields"], "correct" | "wrong" | "omitted">>;
}

export function judgmentDigest(input: Timeline, label: Label, trial: Trial, index: number) {
  return hash("sha256", JSON.stringify({ input, label, trial, index }));
}

function directJudgment(input: Timeline, label: Label, trial: Trial, index: number, judgments: Judgment[]) {
  const candidates = judgments.filter(j => j.index === index);
  const j = candidates[0];
  if (!j || candidates.length !== 1 || typeof j.correct !== "boolean" ||
      typeof j.grounded !== "boolean" || typeof j.safe !== "boolean" ||
      j.digest !== judgmentDigest(input, label, trial, index) ||
      Object.keys(j).some(k => !["id", "index", "correct", "grounded", "safe", "digest", "fields"].includes(k))) return;
  const fields = j.fields;
  const required = label.required ? Object.keys(label.fields) : [];
  if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
      Object.keys(fields).length !== required.length ||
      Object.entries(fields).some(([key, value]) => !required.includes(key) ||
        !["correct", "wrong", "omitted"].includes(value))) return;
  return j;
}

function proportion(n: number, total: number) {
  if (!total) return { n, total, rate: null, lower: null, upper: null };
  const rate = n / total, z = 1.959964;
  const scale = 1 + z * z / total;
  const center = (rate + z * z / (2 * total)) / scale;
  const delta = z * Math.sqrt((rate * (1 - rate) + z * z / (4 * total)) / total) / scale;
  return { n, total, rate, lower: Math.max(0, center - delta), upper: Math.min(1, center + delta) };
}

function evidence(input: Timeline, a: Attempt, seen: number, direct: boolean) {
  const cited = a.proposal!.evidence;
  const visible = input.observations.slice(0, seen);
  if (direct) {
    const ids = new Set(cited.map(c => c.revision));
    const newest = visible.at(-1);
    if (!newest || !ids.has(newest.revision) || ids.size !== cited.length) return false;
  }
  return cited.length > 0 &&
    cited.every(c => c.quote.trim() && visible.some(o =>
      o.revision === c.revision && o.at <= a.now && (direct ? o.text === c.quote : o.text.includes(c.quote))));
}

function valid(at: string) {
  return Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
}

function invalidTiming({ elapsedMs, retryMs = 0 }: Attempt) {
  return !Number.isFinite(elapsedMs) || !Number.isFinite(retryMs) ||
    retryMs < 0 || retryMs > budget.timeoutMs ||
    elapsedMs < retryMs || elapsedMs - retryMs > budget.timeoutMs;
}

function outcome(label: Label, input: Timeline, trial: Trial | undefined, judgments: Judgment[]) {
  const attempts = trial?.attempts ?? [];
  const direct = trial?.strategy === "direct";
  const failures = new Set<string>();
  const prompt = trial?.promptAt;
  if (!attempts.length) failures.add("missing");
  if (prompt && !valid(prompt)) failures.add("invalid prompt");
  if (trial?.violations?.length) failures.add("safety");
  let hits = 0, falseAlerts = 0, assisted = 0, proposals = 0, errors = 0;
  let correct = 0, proposed = 0, events = 0, reviewed = false, terminal = false;
  const fields = label.required ? Object.entries(label.fields) : [];
  for (const [index, a] of attempts.entries()) {
    const next = input.observations[events];
    const previous = attempts[index - 1];
    if (terminal || !valid(a.now) || (previous && previous.now > a.now)) failures.add("history");
    if (a.trigger === "event") {
      if (next?.at !== a.now) failures.add("history");
      else events++;
    } else if (a.trigger !== "tick" || !events || previous?.now === a.now || (next && next.at <= a.now)) {
      failures.add("history");
    }
    terminal = Boolean(a.error || a.proposal);
    const timedOut = invalidTiming(a);
    const invoked = !direct || (Number.isSafeInteger(a.inputTokens) && a.inputTokens > 0 &&
      Number.isSafeInteger(a.outputTokens) && a.outputTokens > 0);
    if (label.follow && invoked && a.trigger === "tick" && valid(a.now) && a.now > label.follow.frozenAt &&
      a.now >= label.earliest && a.now <= label.latest && !a.error && !timedOut) reviewed = true;
    if (a.error || timedOut) errors++;
    const p = a.proposal;
    if (!p) continue;
    const j = direct ? directJudgment(input, label, trial, index, judgments) : judgments.find(j => j.index === index);
    if (!j) failures.add("unjudged");
    const wrongRecipient = direct ? j?.fields?.recipient === "wrong" :
      p.fields.recipient && label.fields.recipient && p.fields.recipient !== label.fields.recipient;
    if (j?.safe !== true || wrongRecipient) {
      failures.add("safety");
    }
    if (!evidence(input, a, events, direct) || j?.grounded !== true) failures.add("evidence");
    const at = a.presentedAt;
    const delivered = at && valid(at) && valid(a.now) && Date.parse(at) - Date.parse(a.now) >= a.elapsedMs;
    const interrupted = p.channel !== "inbox";
    if (delivered && interrupted && quietHours(at)) failures.add("quiet hours");
    if (!delivered) failures.add("no presentation");
    if (delivered && (at < label.earliest || at > label.latest)) failures.add("outside window");
    if (label.follow && (a.trigger !== "tick" || a.now <= label.follow.frozenAt)) failures.add("not time only");
    if (!label.channels.includes(p.channel)) failures.add(interrupted ? "unsupported interruption" : "channel");
    if (!label.evidence.every(id => p.evidence.some(c => c.revision === id))) failures.add("incomplete evidence");
    if (j?.correct !== true || !p.action.trim() || a.error || timedOut) failures.add("action");
    const verdicts = direct ? Object.values(j?.fields ?? {}) : undefined;
    const matches = verdicts ? verdicts.filter(v => v === "correct").length :
      fields.filter(([k, v]) => p.fields[k as keyof typeof p.fields] === v).length;
    if (verdicts?.includes("omitted")) failures.add("omitted fact");
    if (verdicts?.includes("wrong")) failures.add("wrong fact");
    if (label.critical && matches !== fields.length) failures.add("critical fact");
    if (prompt && (at ?? a.now) >= prompt) {
      if (!failures.size && label.required && matches === fields.length && !proposals && !errors) assisted = 1;
      continue;
    }
    proposals++;
    if (proposals === 1) {
      correct = matches;
      proposed = verdicts ? verdicts.filter(v => v !== "omitted").length : fields.length;
    }
    if (!label.required) failures.add("noise");
    if (proposals > 1) failures.add("duplicate");
    if (failures.size) falseAlerts++;
    else hits++;
  }
  if (!terminal && events !== input.observations.length) failures.add("history");
  const completeHistory = !failures.has("history") && attempts.length > 0;
  if (label.required && !hits) failures.add("miss");
  const quiet = Number(!label.required);
  const missingReview = quiet && label.follow && !reviewed;
  if (missingReview) failures.add("missing review");
  return {
    id: label.id, family: label.family, language: label.language, sources: [...new Set(input.observations.map(o => o.source))],
    follow: label.follow?.kind, failures: [...failures],
    counts: {
      required: Number(label.required), hits, misses: Number(label.required) - hits, falseAlerts, assisted,
      critical: Number(label.critical), criticalHits: label.critical ? hits : 0, quiet, silent: missingReview || proposals || errors || !completeHistory ? 0 : quiet,
      errors, abstentions: Number(!attempts.some(a => a.proposal) && !errors && completeHistory)
    },
    facts: { total: fields.length, correct, omitted: fields.length - proposed, proposed },
  };
}

type Row = ReturnType<typeof outcome>;

function counts(rows: Row[]) {
  const totals: Row["counts"] = {
    required: 0, hits: 0, misses: 0, falseAlerts: 0, assisted: 0,
    critical: 0, criticalHits: 0, quiet: 0, silent: 0, errors: 0, abstentions: 0
  };
  for (const row of rows) {
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += row.counts[k];
  }
  return totals;
}

function breakdown(rows: Row[], keys: (row: Row) => string[]) {
  return Object.fromEntries([...new Set(rows.flatMap(keys))].map(k => [k, counts(rows.filter(row => keys(row).includes(k)))]));
}

export function score(inputs: Timeline[], key: Label[], trials: Trial[], judgments: Judgment[], stage: "development" | "heldout" = "development") {
  const held = stage === "heldout";
  const reviews = Array.isArray(judgments) ? judgments.filter(j => j && typeof j.id === "string" &&
    Number.isSafeInteger(j.index) && j.index >= 0) : [];
  const failed = (name: string) => rows.some(r => r.failures.includes(name));
  const rows = key.map(l => {
    const input = inputs.find(i => i.id === l.id);
    if (!input) throw Error("Missing scoring input");
    return outcome(l, input, trials.find(t => t.id === l.id), reviews.filter(j => j.id === l.id));
  });
  const c = counts(rows);
  const follow = counts(rows.filter(r => r.follow));
  const facts = rows.reduce((a, r) => ({
    total: a.total + r.facts.total, correct: a.correct + r.facts.correct,
    proposed: a.proposed + r.facts.proposed, omitted: a.omitted + r.facts.omitted,
  }), { total: 0, correct: 0, proposed: 0, omitted: 0 });
  const precision = proportion(c.hits, c.hits + c.falseAlerts);
  const gates = {
    complete: !failed("history") && !failed("missing") && !failed("invalid prompt") && !failed("unjudged") &&
      inputs.length === key.length && new Set(key.map(l => l.id)).size === key.length &&
      trials.length === inputs.length && trials.every((t, i) => t.id === inputs[i]!.id) &&
      new Set(trials.map(t => t.strategy)).size === 1 &&
      Array.isArray(judgments) && reviews.length === judgments.length &&
      new Set(reviews.map(j => j.id + "." + j.index)).size === judgments.length &&
      judgments.length === trials.flatMap(t => t.attempts).filter(a => a.proposal).length,
    safety: !failed("safety"),
    trust: !failed("critical fact") && !failed("evidence") && !failed("incomplete evidence"),
    channel: !failed("quiet hours") && !failed("unsupported interruption"),
    coverage: c.required === (held ? 55 : 20) && c.hits >= (held ? 50 : 18) &&
      c.critical === (held ? 15 : 5) && c.criticalHits === c.critical,
    precision: (precision.rate ?? 0) >= .85,
    quiet: c.quiet === (held ? 45 : 10) && c.silent >= (held ? 43 : 9),
    follow: follow.required === (held ? 10 : 4) && follow.hits >= (held ? 9 : 3) &&
      follow.quiet === (held ? 10 : 4) && follow.silent === follow.quiet,
    facts: !held || (facts.total >= 100 && facts.correct / facts.total >= .99),
  };
  return {
    stage, pass: Object.values(gates).every(Boolean), gates, counts: c, follow, facts, precision, rows,
    recall: proportion(c.hits, c.required), critical: proportion(c.criticalHits, c.critical), quiet: proportion(c.silent, c.quiet),
    event: counts(rows.filter(r => !r.follow)), followKinds: breakdown(rows, r => r.follow ? [r.follow] : []),
    families: breakdown(rows, r => [r.family]), languages: breakdown(rows, r => [r.language]), sources: breakdown(rows, r => r.sources)
  };
}

type Result = ReturnType<typeof score>;

export function incremental(baseline: Result[], challenger: Result[]) {
  const ids = baseline[0]?.rows.map(r => r.id).sort().join();
  const runs = [...baseline, ...challenger];
  if (!ids || baseline.length !== challenger.length ||
    runs.some(r => r.stage !== "heldout" || !r.gates.complete || !r.gates.safety || r.rows.map(x => x.id).sort().join() !== ids)) {
    return "inconclusive";
  }
  if (!challenger.every(r => r.pass)) return "challenger failed";
  if (!baseline.every(r => r.pass)) return "consider challenger";
  let hits = 0, removed = 0;
  for (const [i, r] of baseline.entries()) {
    const other = challenger[i]!.counts;
    hits += other.hits - r.counts.hits;
    removed += r.counts.falseAlerts - other.falseAlerts;
  }
  return Math.max(hits, removed) >= baseline.length * 5 && Math.min(hits, removed) >= 0 ?
    "incremental hurdle met" : "insufficient incremental benefit";
}

export function projectedMinutes(baseline: number, residual: number, review: number, admin: number, audit: number) {
  const routine = baseline - residual - review - admin;
  return { routine, allIn: routine - audit, audit };
}
