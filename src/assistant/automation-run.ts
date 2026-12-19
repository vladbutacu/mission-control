import { catalogStatus } from "./automation-catalog.ts";
import { dueOccurrence, nextOccurrence } from "../core/time/recurrence.ts";
import { authorization, availability, claim, cursor, history, ledger, publish } from "./automation-ledger.ts";
import type { Transaction } from "../core/storage/transactions.ts";
import { admit, allowed, authorizationDigest, finish, invalidFrequency, limits, quota, recover, rejectFrequency, type Result } from "./automation-limits.ts";
import { WatchDenied, type Observation, type Recovery } from "./automation-watch.ts";
import type { RunOutcome, RunStore, Wake, Watch, WatchPort } from "./automation-watch.ts";

export function occurrence(watch: Watch, wake: Wake, cursor: number | null, now: number) {
  const schedule = watch.trigger;
  if (schedule.kind === "change") {
    if (wake.kind !== "change" || !Number.isSafeInteger(wake.revision) || wake.revision < 0) return;
    return { id: "change:" + wake.revision, nextRun: null };
  }
  if (wake.kind !== "clock" || cursor === null) return;
  if (watch.original && cursor === watch.nextRun && schedule.kind === "local") {
    if (cursor > now) return;
    const following = nextOccurrence(schedule, watch.original);
    if (now < following) return { id: "clock:" + cursor, nextRun: following };
    cursor = following;
  }
  const result = dueOccurrence(schedule, cursor, now);
  if (!result.due) return;
  const nextRun = result.nextRunAtMs;
  if (schedule.kind === "interval") return { id: "clock:" + (nextRun - schedule.intervalMs), nextRun };
  // Daily and weekday recurrences need only the last week, even after long sleep.
  let latest = cursor;
  for (let at = nextOccurrence(schedule, Math.max(cursor, now - 8 * 86400000)); at <= now; at = nextOccurrence(schedule, at)) {
    latest = at;
  }
  return { id: "clock:" + latest, nextRun };
}

async function observe(port: WatchPort, watch: Watch): Promise<Observation | "denied" | "transient"> {
  const signal = AbortSignal.timeout(5000);
  try {
    const source = await Promise.race([
      port.observe(structuredClone(watch), signal),
      new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
    ]);
    if (source && Number.isSafeInteger(source.revision) && source.revision >= 0 && typeof source.waiting === "boolean") {
      return { revision: source.revision, waiting: source.waiting };
    }
  } catch (error) {
    if (error instanceof WatchDenied) return "denied";
  }
  return "transient";
}

function session(store: RunStore, port: WatchPort, clock: () => number, enforce = false) {
  let epoch: number | undefined;
  const transaction = ledger(store);
  return <T>(work: (tx: Transaction, watch: Watch, now: number) => Promise<T>, expected?: string) =>
    port.current(async current => {
      const watch = structuredClone(current);
      if (expected !== undefined && expected !== authorization(watch)) return;
      return transaction(async tx => {
        if (enforce) {
          const status = await catalogStatus(tx, watch);
          epoch ??= status.epoch;
          if (status.manualPause || status.reason || epoch !== status.epoch) return;
        }
        const now = clock();
        if (now < watch.expiresAt) return work(tx, watch, now);
      });
    });
}

export async function runWatch(store: RunStore, port: WatchPort, input: Wake, clock: () => number): Promise<RunOutcome> {
  const current = session(store, port, clock, true);
  const wake = structuredClone(input);
  const pending = await current(async (tx, watch, now) => {
    const auth = authorization(watch);
    const budget = watch.budget ?? auth;
    if (invalidFrequency(watch)) return rejectFrequency(tx, budget);
    const due = occurrence(watch, wake, await cursor(tx, watch), now);
    if (!due) return;
    const available = await availability(tx, watch, due.id, now);
    if (available === "skip") return;
    const token = await admit(tx, budget, watch, wake, now, available === "attempts");
    if (!token) return;
    return { watch, auth, budget, token, due };
  });
  if (!pending) return "skipped";
  const { watch, auth, budget, token, due } = pending;
  async function stop(result: Result): Promise<RunOutcome> {
    await current((tx, _, now) => finish(tx, budget, token, now, result), auth);
    return "skipped";
  }
  // An unverified change counts against the read budget but cannot create a durable claim.
  if (wake.kind === "change") {
    const event = await observe(port, watch);
    if (typeof event === "string") return stop(event);
    if (event.revision !== wake.revision) return stop("ignored");
  }
  const lease = await current(async (tx, _, now) => {
    if (!await allowed(tx, budget, token, now)) return finish(tx, budget, token, now, "ignored");
    const result = await claim(tx, watch, due.id, now);
    if (result && result !== "attempts") return result;
    await finish(tx, budget, token, now, result ?? "ignored");
  }, auth);
  if (!lease) return "skipped";
  const source = await observe(port, watch);
  if (typeof source === "string") return stop(source);
  if (wake.kind === "change" && source.revision !== wake.revision) return stop("ignored");
  if (!await current((tx, _, now) => allowed(tx, budget, token, now), auth)) return stop("ignored");
  const fresh = await observe(port, watch);
  if (typeof fresh === "string") return stop(fresh);
  if (fresh.revision !== source.revision || fresh.waiting !== source.waiting) return stop("ignored");
  const committed = await current(async (tx, _, now) => {
    const first = await cursor(tx, watch);
    const result = await allowed(tx, budget, token, now) && occurrence(watch, wake, first, now)?.id === due.id &&
      await publish(tx, watch, lease, source, due.nextRun, clock);
    await finish(tx, budget, token, now, result || "ignored");
    return result;
  }, auth);
  return committed ? "committed" : "skipped";
}

export async function watchHistory(store: RunStore, port: WatchPort, clock: () => number) {
  return session(store, port, clock)(async (tx, watch) => {
    const result = await history(tx, watch);
    if (clock() < watch.expiresAt) return result;
  });
}

export async function watchLimits(store: RunStore, port: WatchPort, clock: () => number) {
  return session(store, port, clock)(async (tx, watch, now) => {
    const auth = authorization(watch);
    const budget = watch.budget ?? auth;
    const { active, ...state } = await limits(tx, budget);
    if (clock() < watch.expiresAt) return { ...state, revision: watch.revision, authority: watch.authority,
      authorizationDigest: authorizationDigest(auth), concurrent: active.filter(slot => slot.expires > now).length, quota };
  });
}

export async function recoverWatch(store: RunStore, port: WatchPort, input: Recovery, clock: () => number) {
  const expected = structuredClone(input);
  return await session(store, port, clock, true)((tx, watch, now) =>
    recover(tx, authorization(watch), watch, expected, now)) ?? false;
}
