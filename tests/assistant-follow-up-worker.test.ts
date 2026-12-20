import { expect, it, onTestFinished } from "vitest";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");
const base = Date.UTC(2027, 2, 27, 21);
const hour = 3600000;
const subject = "Collect the photographs";
const check = { lease: { scope, epoch: 0 }, request: "Check with me before collection.", subject,
  citations: [], nextStep: "Check the collection point.",
  change: { action: "save", requestId: "collection", expectedRevision: 0,
    assertion: { kind: "commitment", owner: "user", status: "open" },
    followUp: { kind: "checkpoint" }, due: { from: base + hour, until: base + 6 * hour } },
} as const;

async function session() {
  const { options } = await fixture();
  async function launch(create: boolean, at: number, timer = true) {
    const service = await startAdvisoryService({ ...options, create, followUps: { at, timer } });
    onTestFinished(() => service.stop());
    return service;
  }
  const worker = await launch(true, base, false);
  return { worker, launch };
}

mac("replays the same due checkpoint once when the worker timer is restored", async () => {
  const { worker, launch } = await session();
  const schedule = (await worker.read()).reviews![0]!;
  expect(schedule.state).toBe("off");
  expect(await worker.adjustReview({ ref: schedule.ref, action: "enable" }, () => true)).toBe(true);
  const pending = await worker.suggest({ ...check, citations: [] });
  expect(pending.status).toBe("ready");
  expect((await worker.review(pending.proposal!.ref, () => true)).status).toBe("saved");
  const due = base + hour;
  expect(await worker.advanceClock(due)).toBe(true);
  expect((await worker.read()).items).toHaveLength(0);
  await worker.stop();
  const restarted = await launch(false, due);
  const [item] = (await restarted.read()).items;
  expect(item).toMatchObject({ title: subject, revision: 1, note: check.nextStep, followUp: { dueAt: due } });
  await restarted.stop();
  const recovered = await launch(false, due);
  expect((await recovered.read()).items).toEqual([item]);
});

mac("rejects expired, stale or absent confirmation without losing the worker", async () => {
  const { worker } = await session();
  const { ref } = (await worker.read()).reviews![0]!;
  const enable = { ref, action: "enable" } as const;
  expect(await worker.adjustReview(enable, () => false)).toBe(false);
  let visits = 0;
  expect(await worker.adjustReview(enable, () => {
    if (++visits > 1) throw Error("Confirmation session ended");
    return true;
  })).toBe(false);
  expect((await worker.read()).reviews![0]!.state).toBe("off");
  expect(await worker.adjustReview(enable, () => true)).toBe(true);
  expect(await worker.adjustReview(enable, () => true)).toBe(false);
  const active = (await worker.read()).reviews![0]!;
  expect(active.state).toBe("active");
  expect(await worker.adjustReview({ ref: active.ref, action: "pause" }, () => true)).toBe(true);
  expect(await worker.adjustReview({ ref: active.ref, action: "remove" }, () => true)).toBe(false);
  expect((await worker.read()).reviews![0]!.state).toBe("paused");
  expect(await worker.advanceClock(base - 1)).toBe(false);
  expect(await worker.advanceClock(base + 31 * 24 * hour)).toBe(true);
  expect((await worker.read()).reviews![0]!.state).toBe("off");
});

mac("withdraws ambiguous questions and pending details when Inbox forgets a commitment", async () => {
  const { worker, launch } = await session();
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  const proposed = await worker.suggest({ ...check, citations: [] });
  expect((await worker.review(proposed.proposal!.ref, () => true)).status).toBe("saved");
  await worker.stop();
  const active = await launch(false, base + hour);
  const decision = (await active.read()).items[0]!;
  const question = await active.suggest({ lease: null, request: "Which collection point?", subject, citations: [] });
  expect(question.status).toBe("clarify");
  expect(await active.adjustReview({ action: "forget", ref: decision.followUp!.ref }, () => true)).toBe(true);
  expect((await active.clarify(question.id!, check.lease, () => true)).status).toBe("conflict");
  const state = await active.read();
  expect(state.advisories ?? []).toEqual([]);
  expect(JSON.stringify(state)).not.toContain(subject);
});
