import { isDeepStrictEqual } from "node:util";
import { runPi, type Driver } from "./pi-session.ts";
import { SchedulePlugin, type ScheduleGrant } from "./schedule.ts";
import { investigate, type Source, type Transport, type Wake } from "./investigate.ts";
import { beginWake, dueWake, failWake, finishSchedule, finishWake, type WorkState } from "./work.ts";

type Store = {
  load(): WorkState;
  commit(version: number, next: WorkState): WorkState;
};

export type SchedulePreview = Readonly<{
  operation: "create_review";
  destination: "local-simulator";
  triggerId: string;
  version: number;
  instruction: string;
  purpose: string;
  intervalMinutes: number;
  grant: Readonly<ScheduleGrant>;
}>;

type PrivateRun = {
  drive: Driver;
  review?: {
    owner: string;
    instruction: string;
    grant(): ScheduleGrant | null;
    now?(): number;
    confirm?(preview: SchedulePreview): Promise<SchedulePreview | null>;
  };
};

export async function reviewChange(store: Store, wake: Omit<Wake, "previous">, send: Transport, pi?: PrivateRun) {
  const current = store.load();
  const triggerId = wake.trigger.id;
  if (current.paused) throw Error("paused");
  if (current.triggers.includes(triggerId)) throw Error("duplicate wake");
  if (triggerId.startsWith("review:") && dueWake(current, Date.parse(wake.now))?.triggerId !== triggerId) {
    throw Error("not due");
  }
  const claim = store.commit(current.version, beginWake(current, triggerId));
  try {
    const review = pi?.review;
    const instruction = review?.instruction;
    const grant = structuredClone(review?.grant());
    const time = Date.parse(wake.now);
    if (review && (!grant || grant.owner !== review.owner || grant.action !== "review-private-inbox" ||
      !review.instruction.trim() || grant.expiresAt <= time || triggerId.startsWith("review:"))) throw Error("unauthorized");
    const sources = wake.sources;
    const consulted = new Set<Source>();
    const context = pi ? claim : current;
    const hasAccess = () => wake.sources === sources && context.noteSources?.every(key => Object.hasOwn(sources, key) && sources[key] != null);
    const authorized = hasAccess();
    const previous = !review && authorized ? context.suggestion ?? context.waiting?.reason : undefined;
    const previousIsSuggestion = !!previous && !!context.suggestion;
    function checkAccess(source?: Source) {
      const latest = store.load();
      if (latest.version !== claim.version || latest.paused || latest.active !== triggerId) throw Error("revoked");
      if (pi && authorized && !hasAccess()) throw Error("revoked");
      if (source) consulted.add(source);
      for (const key of consulted) {
        if (wake.sources !== sources || !Object.hasOwn(sources, key)) throw Error("revoked");
      }
    }
    if (previous) for (const key of context.noteSources ?? []) checkAccess(key);
    const transport: Transport = (body, signal) => {
      checkAccess();
      if (review && !isDeepStrictEqual(grant, review.grant())) throw Error("revoked");
      return send(body, signal);
    };
    const input = { now: wake.now, trigger: wake.trigger, sources, ...(previous && { previous }) };
    const result = pi ? await runPi(review ? {
      now: wake.now, trigger: { id: triggerId, text: review.instruction }, sources: {},
    } : { ...input, previousIsSuggestion }, transport, pi.drive, checkAccess, review && grant ? {
      instruction: review.instruction, minMinutes: grant.minMinutes,
    } : undefined) : await investigate(input, transport, current.calendar, checkAccess);
    checkAccess();
    if (review && !isDeepStrictEqual(grant, review.grant())) throw Error("revoked");
    if (review && grant && instruction && "proposed" in result && result.proposed) {
      if (!review.confirm || !review.now) throw Error("missing human confirmation");
      const preview: SchedulePreview = Object.freeze({
        operation: "create_review", destination: "local-simulator", triggerId, version: claim.version,
        instruction, purpose: result.proposed.purpose.trim(), intervalMinutes: result.proposed.intervalMinutes,
        grant: Object.freeze(grant),
      });
      const clock = review.now;
      const checkSchedule = () => {
        const at = clock.call(review);
        if (!Number.isSafeInteger(at) || !Number.isFinite(time) || at < time || at + preview.intervalMinutes * 60_000 >= preview.grant.expiresAt ||
            review.owner !== preview.grant.owner || review.instruction !== preview.instruction ||
            !isDeepStrictEqual(preview.grant, review.grant())) throw Error("revoked");
        checkAccess();
        return at;
      };
      const issued = checkSchedule();
      if (await review.confirm(preview) !== preview) throw Error("missing human confirmation");
      const at = checkSchedule();
      if (at < issued || at - issued >= 120_000) throw Error("stale confirmation");
      const plugin = new SchedulePlugin(grant.owner, () => at, () => grant, current.schedules);
      const schedule = plugin.create(triggerId, { purpose: preview.purpose, intervalMinutes: preview.intervalMinutes });
      const next = finishSchedule(claim, plugin.snapshot());
      return { ...result, schedule, state: store.commit(claim.version, next) };
    }
    if (!result.decision) throw Error("missing decision");
    const { outcome, evidence, note, revisit, move } = result.decision;
    const retain = pi && authorized && claim.suggestion && outcome === "quiet";
    const next = finishWake(claim, {
      version: claim.version, triggerId, evidence: retain ? claim.evidence : evidence,
      ...(retain && { suggestion: claim.suggestion }),
      ...((outcome === "withdraw" || (!pi && current.suggestion && outcome === "quiet")) && { withdrawal: note }),
      ...((outcome === "suggest" || outcome === "ask") && { suggestion: note }),
      ...(outcome === "wait" && revisit && { waiting: { reason: note, due: Date.parse(revisit) } }),
      ...(move && current.calendar && { move: {
        target: move.target, start: Date.parse(move.start), calendarVersion: current.calendar.version,
      } }),
    });
    const persisted = next.waiting || next.suggestion
      ? { ...next, noteSources: retain && claim.noteSources ? claim.noteSources : [...consulted] } : next;
    return { ...result, state: store.commit(claim.version, persisted) };
  } catch (error) {
    if (store.load().version === claim.version) store.commit(claim.version, failWake(claim));
    throw error;
  }
}

export async function reviewDue(store: Store, now: string, sources: Wake["sources"], send: Transport, drive?: Driver) {
  const due = dueWake(store.load(), Date.parse(now));
  if (!due) return;
  return reviewChange(store, { now, sources, trigger: { id: due.triggerId, text: "Scheduled review is due." } }, send, drive && { drive });
}
