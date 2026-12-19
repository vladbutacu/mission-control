import { exact, integer, requireValid } from "../../memory/engine.ts";

export type ReviewOptions = true | { at: number; timer: boolean };

function valid(at: number) {
  return integer(at) && Number.isFinite(new Date(at + 31 * 86400000).getTime());
}

export function reviewArguments(input?: ReviewOptions) {
  if (input === undefined) return [];
  if (input === true) return ["worker"];
  exact(input, "at", "timer");
  requireValid(valid(input.at) && typeof input.timer === "boolean");
  return [input.timer ? "advance" : "held", String(input.at)];
}

// The injected clock belongs to the disposable supervisor. No viewer route can advance it.
export function reviewClock(kind: string | undefined, stamp: string | undefined) {
  if (!kind) return;
  if (kind === "worker" && stamp === undefined) return { now: Date.now, automatic: true, timer: true };
  let at = Number(stamp);
  requireValid((kind === "advance" || kind === "held") && valid(at) && stamp === String(at));
  return {
    now: () => at, automatic: false, timer: kind === "advance",
    advance(next: number) {
      if (!valid(next) || next < at) return false;
      at = next;
      return true;
    },
  };
}

export type ReviewClock = NonNullable<ReturnType<typeof reviewClock>>;
