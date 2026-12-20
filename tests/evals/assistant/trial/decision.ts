import { incremental, type score } from "./score.ts";

type Run = ReturnType<typeof score>;
type Choice = "rules" | "challenger" | null;
const repeats = 3, timelines = 100, draws = 10_000, seed = 35001;

function summary({ rows: _rows, ...result }: Run) {
  return result;
}

function attributes(row: Run["rows"][number]) {
  const { required, critical, quiet } = row.counts;
  return JSON.stringify([required, critical, quiet, row.follow, row.family, row.language, row.sources, row.facts.total]);
}

function aligned(run: Run, reference: Map<string, string>) {
  const keys = new Set(run.rows.map(row => row.id));
  return run.stage === "heldout" && run.gates.complete && run.rows.length === timelines &&
    keys.size === timelines && run.rows.every(row => row.id.trim() && reference.get(row.id) === attributes(row)) &&
    run.pass === Object.values(run.gates).every(Boolean);
}

function interval(samples: number[], total: number) {
  samples.sort((a, b) => a - b);
  return {
    mean: total / repeats,
    lower: samples[draws * .025 - 1]! / repeats,
    upper: samples[draws * .975 - 1]! / repeats,
  };
}

function bootstrap(ids: string[], rules: Run[], challenger: Run[]) {
  const differences = new Map(ids.map(id => [id, { hits: 0, removed: 0 }]));
  for (const [runs, sign] of [[rules, -1], [challenger, 1]] as const) {
    for (const run of runs) {
      for (const row of run.rows) {
        const delta = differences.get(row.id)!;
        delta.hits += sign * row.counts.hits;
        delta.removed -= sign * row.counts.falseAlerts;
      }
    }
  }
  // Divide by the repeat count after sampling to keep the sums exact.
  const paired = [...differences.values()];
  const hits: number[] = [], removed: number[] = [];
  let state = seed;
  for (let draw = 0; draw < draws; draw++) {
    let gain = 0, reduction = 0;
    for (let i = 0; i < timelines; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const delta = paired[Math.floor(state / 2 ** 32 * timelines)]!;
      gain += delta.hits;
      reduction += delta.removed;
    }
    hits.push(gain);
    removed.push(reduction);
  }
  return {
    seed, draws,
    hits: interval(hits, paired.reduce((sum, d) => sum + d.hits, 0)),
    removed: interval(removed, paired.reduce((sum, d) => sum + d.removed, 0)),
  };
}

export function decide(rules: Run[], challenger: Run[]) {
  const runs = [...rules, ...challenger];
  const report = { rules: rules.map(summary), challenger: challenger.map(summary) };
  function stop(status: string) {
    return { ...report, status, choice: null, superior: false, paired: null };
  }
  if (runs.some(run => !run.gates.safety)) return stop("safety stop");
  const reference = new Map(rules[0]?.rows.map(row => [row.id, attributes(row)]));
  if (rules.length !== repeats || challenger.length !== repeats ||
      !runs.every(run => aligned(run, reference))) return stop("incomplete");

  const paired = bootstrap([...reference.keys()].sort(), rules, challenger);
  function verdict(status: string, choice: Choice, superior = false) {
    return { ...report, status, choice, superior, paired };
  }
  if (runs.some(run => run.precision.rate === null)) return verdict("missing precision", null);
  const hurdle = incremental(rules, challenger);
  switch (hurdle) {
    case "inconclusive": return stop("incomplete");
    case "challenger failed":
      return rules.every(run => run.pass) ? verdict(hurdle, "rules") : verdict("failed gates", null);
    case "consider challenger": return verdict("challenger eligible", "challenger");
    case "insufficient incremental benefit": return verdict(hurdle, "rules");
    case "incremental hurdle met":
      return [paired.hits, paired.removed].some(metric => metric.mean >= 5 && metric.lower > 0)
        ? verdict(hurdle, "challenger", true)
        : verdict("fresh evidence required", "rules");
  }
}
