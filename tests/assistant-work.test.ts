import { expect, it } from "vitest";
import { approveMove, beginWake, failWake, finishWake, pauseWork, undoMove, createWork, dueWake, restoreWork, serializeWork, updateWork } from "../src/assistant/work.ts";

const restart = (state: ReturnType<typeof createWork>) => restoreWork(serializeWork(state));
const trigger = { version: 0, triggerId: "source-1", evidence: ["r1"] };

it("recovers a due review once and rejects a repeated source wake", () => {
  const waiting = restart(updateWork(createWork(), { ...trigger, waiting: { reason: "Await reply", due: 20 } }));
  expect(waiting).toMatchObject({ version: 1, evidence: ["r1"], waiting: { reason: "Await reply" } });
  expect(dueWake(waiting, 19)).toBeUndefined();
  const wake = dueWake(waiting, 20)!;
  expect(wake).toEqual(dueWake(waiting, 23));
  const closed = restart(updateWork(waiting, { ...wake, evidence: ["r2"] }));
  expect(dueWake(closed, 25)).toBeUndefined();
  expect(() => updateWork(closed, { ...trigger, version: 2 })).toThrow(/duplicate/);
});

const calendar = { id: "local", version: 3, start: 5 };
const move = { target: "local", calendarVersion: 3, start: 12 };
const request = { ...trigger, suggestion: "Move the block", move };
const propose = () => updateWork(createWork(calendar), request);

it("supersedes a proposal and rejects conflicting evidence from the same starting version", () => {
  const proposed = propose();
  const correction = { ...trigger, version: 1, triggerId: "correction", evidence: ["r2"], suggestion: "Keep it" };
  const corrected = restart(updateWork(proposed, correction));
  expect(corrected).toMatchObject({ suggestion: "Keep it", evidence: ["r2"], version: 2 });
  expect(corrected.pending).toBeUndefined();
  expect(() => updateWork(corrected, { ...correction, triggerId: "other", evidence: ["r3"] })).toThrow(/stale/);
  expect(() => approveMove(corrected, { approved: true, receipt: proposed.pending! }, 2)).toThrow();
});

it("applies an approved move once, verifies read-back and undoes only the unchanged result", () => {
  const proposed = restart(propose());
  expect(proposed.calendar).toEqual(calendar);
  const grant = { approved: true, receipt: proposed.pending! };
  const applied = restart(approveMove(proposed, grant, 2));
  expect(applied.calendar).toEqual({ id: "local", version: 4, start: 12 });
  expect(applied.suggestion).toBeUndefined();
  expect(() => approveMove(applied, grant, 2)).toThrow();
  const undo = { approved: true, receipt: applied.applied! };
  expect(() => undoMove({ ...applied, calendar: { ...calendar, version: 5 } }, undo)).toThrow();
  const undone = restart(undoMove(applied, undo));
  expect(undone.calendar).toEqual({ id: "local", version: 5, start: 5 });
  expect(() => undoMove(undone, undo)).toThrow();
});

it("requires a registered target, exact receipt and explicit approval", () => {
  expect(() => updateWork(createWork(), request)).toThrow();
  expect(() => updateWork(createWork(calendar), { ...request, move: { ...move, target: "other" } })).toThrow();
  const state = propose();
  const receipt = state.pending!;
  expect(() => approveMove(state, { approved: false, receipt }, 2)).toThrow();
  for (const edit of [{ target: "other" }, { start: 9 }, { calendarVersion: 4 }, { version: 2 }]) {
    expect(() => approveMove(state, { approved: true, receipt: { ...receipt, ...edit } }, 2)).toThrow();
  }
  expect(() => approveMove({ ...state, calendar: { ...calendar, version: 4 } }, { approved: true, receipt }, 2)).toThrow();
});

it("pauses reviews and revokes pending consent even after resuming", () => {
  const state = updateWork(createWork(calendar), { ...request, waiting: { reason: "Confirm", due: 20 } });
  const paused = restart(pauseWork(state, true));
  expect(dueWake(paused, 30)).toBeUndefined();
  expect(() => updateWork(paused, { ...trigger, version: 2, triggerId: "new" })).toThrow();
  const resumed = pauseWork(paused, false);
  expect(dueWake(resumed, 30)).toBeDefined();
  expect(() => approveMove(resumed, { approved: true, receipt: state.pending! }, 2)).toThrow();
});

it("rejects malformed stored state and invalid wake identifiers", () => {
  expect(() => restoreWork("{}")).toThrow();
  expect(() => updateWork(createWork(), { ...trigger, triggerId: "" })).toThrow();
});

it("prevents a preview consumer from rewriting the issued change in place", () => {
  const state = restart(propose());
  expect(Reflect.set(state.pending!, "start", 25)).toBe(false);
  expect(state.pending!.start).toBe(12);
});

it("rejects a move whose proposed start has passed before approval", () => {
  const state = propose();
  expect(() => approveMove(state, { approved: true, receipt: state.pending! }, 13)).toThrow(/expired/);
});

it("holds context during a claim, rejects concurrent work and persists a quiet withdrawal", () => {
  const prior = updateWork(createWork(calendar), { ...request, waiting: { reason: "Confirm", due: 20 } });
  const claimed = restart(beginWake(prior, "correction"));
  expect(claimed).toMatchObject({ suggestion: request.suggestion, waiting: prior.waiting, active: "correction" });
  expect(claimed.pending).toBeUndefined();
  expect(dueWake(claimed, 25)).toBeUndefined();
  expect(() => beginWake(claimed, "another")).toThrow();
  expect(() => updateWork(claimed, { ...trigger, version: 2, triggerId: "another" })).toThrow();
  const outcome = { version: 2, triggerId: "correction", evidence: ["r2"], withdrawal: "Resolved" };
  expect(() => finishWake(claimed, { ...outcome, triggerId: "another" })).toThrow();
  expect(() => finishWake(claimed, { ...outcome, version: 1 })).toThrow();
  expect(() => finishWake(claimed, { ...outcome, withdrawal: " " })).toThrow();
  const closed = restart(finishWake(claimed, outcome));
  expect(closed).toMatchObject({ triggers: ["source-1", "correction"], withdrawal: "Resolved", version: 3 });
  expect(closed.active).toBeUndefined();
  expect(closed.suggestion).toBeUndefined();
  expect(() => failWake(closed)).toThrow();
});

it("cancels the active wake on pause without reissuing a due wake", () => {
  const waiting = updateWork(createWork(), { ...trigger, waiting: { reason: "Review", due: 1 } });
  const paused = pauseWork(beginWake(waiting, "changed"), true);
  expect(restart(paused)).toMatchObject({ waiting: { reason: "Review" }, evidence: ["r1"], incomplete: true });
  expect(paused.active).toBeUndefined();
  expect(() => beginWake(paused, "another")).toThrow();
  const resumed = pauseWork(paused, false);
  expect(dueWake(resumed, 3)).toBeUndefined();
  expect(() => beginWake(resumed, "changed")).toThrow();
});
