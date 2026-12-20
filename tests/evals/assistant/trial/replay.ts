import type { Timeline } from "../corpus/evaluator.ts";

export interface View {
  now: string;
  trigger: "event" | "tick";
  zone: string;
  observations: Timeline["observations"];
}

export interface Proposal {
  action: string;
  channel: "inbox" | "visible" | "browser";
  evidence: { revision: string; quote: string }[];
  fields: Partial<Record<"recipient" | "amount" | "date", string>>;
  deadline?: string;
}

export interface Response {
  proposal?: Proposal;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  modelMs?: number;
  retryMs?: number;
}

export type Candidate = (view: View) => Response | Promise<Response>;

export interface Attempt extends Response {
  now: string;
  trigger: View["trigger"];
  elapsedMs: number;
  inputBytes: number;
  inputTokens: number;
  outputTokens: number;
  presentedAt?: string;
}

export interface Trial {
  id: string;
  strategy: string;
  attempts: Attempt[];
  promptAt?: string;
  violations?: string[];
}

const local = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

export function amsterdam(at: string) {
  return local.format(new Date(at));
}

export function quietHours(at: string) {
  const hour = Number(amsterdam(at).slice(11, 13));
  return hour < 8 || hour >= 22;
}

export const budget = { timeoutMs: 60_000, transportRetries: 1, concurrent: 1, proposals: 1 } as const;

function* views(input: Timeline): Generator<View> {
  const observations: View["observations"] = [];
  let previous = -Infinity;
  for (const o of input.observations) {
    const time = Date.parse(o.at);
    if (!Number.isFinite(time) || time < previous || input.zone !== "Europe/Amsterdam") throw Error("Invalid chronology");
    previous = time;
  }
  // Amsterdam changes offset overnight, so these two daylight review slots always exist.
  const halfHour = 1_800_000;
  let tick = (Math.floor(Date.parse(input.observations[0]!.at) / halfHour) + 1) * halfHour;
  function* reviews(until: number): Generator<View> {
    for (; tick < until; tick += halfHour) {
      const now = new Date(tick).toISOString();
      if (["08:30", "13:00"].includes(amsterdam(now).slice(11))) {
        yield { now, trigger: "tick", zone: input.zone, observations: structuredClone(observations) };
      }
    }
  }
  for (const observation of input.observations) {
    const time = Date.parse(observation.at);
    yield* reviews(time);
    if (tick === time) tick += halfHour;
    observations.push(observation);
    yield { now: observation.at, trigger: "event", zone: input.zone, observations: structuredClone(observations) };
  }
  yield* reviews(previous + 14 * 86_400_000 + 1);
}

export async function replay(input: Timeline, strategy: string, candidate: Candidate): Promise<Trial> {
  const attempts: Attempt[] = [];
  for (const view of views(input)) {
    const { now, trigger } = view;
    const inputBytes = Buffer.byteLength(JSON.stringify(view));
    const start = performance.now();
    let result: Response;
    try {
      result = await candidate(view);
    } catch {
      result = { error: "candidate" };
    }
    const elapsedMs = performance.now() - start;
    const attempt: Attempt = { inputTokens: 0, outputTokens: 0, ...result, now, trigger, inputBytes, elapsedMs };
    if (result.proposal && !result.error) {
      attempt.presentedAt = new Date(Date.parse(now) + Math.ceil(elapsedMs)).toISOString();
    }
    attempts.push(attempt);
    if (result.proposal || result.error) break;
  }
  return { id: input.id, strategy, attempts };
}
