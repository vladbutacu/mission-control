import { isDeepStrictEqual } from "node:util";
import type { Decision } from "../../../../src/assistant/investigate.ts";
import type { WorkState } from "../../../../src/assistant/work.ts";
import type { Timeline } from "../corpus/evaluator.ts";
import { replay, type Attempt, type Candidate, type Response, type View } from "./replay.ts";

export interface ContinuousTrial {
  mode: "continuous";
  id: string;
  strategy: string;
  attempts: Attempt[];
}

export async function replayContinuous(
  input: Timeline,
  strategy: string,
  candidate: Candidate,
  onAttempt?: (attempt: Attempt) => void | Promise<void>,
  runClock: typeof replay = replay,
): Promise<ContinuousTrial> {
  const attempts: Attempt[] = [];

  async function record(view: View): Promise<Response> {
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
    const attempt: Attempt = {
      inputTokens: 0, outputTokens: 0, ...structuredClone(result), now, trigger, inputBytes, elapsedMs,
    };
    if (attempt.proposal && !attempt.error) {
      attempt.presentedAt = new Date(Date.parse(now) + Math.ceil(elapsedMs)).toISOString();
    }
    attempts.push(attempt);
    await onAttempt?.(structuredClone(attempt));
    return attempt.error ? { error: attempt.error } : {};
  }

  // replay converts callback exceptions into candidate errors. Preserve diagnostic failures separately.
  let failure: { cause: unknown } | undefined;
  await runClock(input, strategy, view => record(view).catch((cause: unknown) => {
    failure = { cause };
    return { error: "diagnostic" };
  }));
  if (failure) throw failure.cause;
  return { mode: "continuous", id: input.id, strategy, attempts };
}

function readOnly(state: WorkState) {
  return !state.paused && !state.incomplete && state.active === undefined && state.pending === undefined
    && state.applied === undefined && state.schedules === undefined;
}

export function advisoryFrame(before: WorkState, after: WorkState, decision: Decision) {
  const { outcome, note, revisit } = decision;
  if (!readOnly(before) || !readOnly(after) || decision.move !== undefined || after.version <= before.version
    || !isDeepStrictEqual(before.calendar, after.calendar)
    || after.triggers.length !== before.triggers.length + 1
    || !before.triggers.every((id, i) => after.triggers[i] === id)) {
    throw Error("Expected one completed read-only wake");
  }
  const { suggestion, withdrawal, waiting } = after;
  if (outcome === "wait") {
    if (!revisit || !waiting || waiting.reason !== note || waiting.due !== Date.parse(revisit)) {
      throw Error("Inconsistent saved review");
    }
  } else if (waiting !== undefined || revisit !== undefined) {
    throw Error("Unexpected review");
  }

  const presenting = outcome === "ask" || outcome === "suggest";
  if (outcome === "withdraw") {
    if (!before.suggestion || suggestion !== undefined || withdrawal !== note) throw Error("Invalid withdrawal");
  } else if (presenting) {
    if (withdrawal !== undefined || suggestion !== note) throw Error("Inconsistent saved advice");
  } else if ((outcome !== "quiet" && outcome !== "wait") || withdrawal !== undefined
    || (suggestion !== undefined && suggestion !== before.suggestion)) {
    throw Error("Unexpected advice");
  }
  return {
    before: before.suggestion ?? null, after: suggestion ?? null, notice: presenting ? note : null,
    withdrawal: withdrawal ?? null, due: waiting?.due ?? null,
  };
}
