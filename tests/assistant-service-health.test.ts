import { expect, it, onTestFinished } from "vitest";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { fixture } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");
const at = Date.UTC(2027, 2, 27, 21);
const day = 86400000;

mac("reports committed reviews and blocks overdue checks without advancing on reads", async () => {
  const { options } = await fixture();
  const worker = await startAdvisoryService({ ...options, create: true, followUps: { at, timer: false } });
  onTestFinished(() => worker.stop());
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  expect(await worker.health()).toMatchObject({ mode: "ready", lastSuccess: at });
  expect(await worker.advanceClock(at + day)).toBe(true);
  expect((await worker.read()).health).toMatchObject({ mode: "blocked", lastSuccess: at });
  expect(await worker.health()).toMatchObject({ mode: "blocked", lastSuccess: at });
});

mac.each([90_000, day])("recovers a due checkpoint after %i ms under a new owner without a viewer", async delay => {
  const { options } = await fixture();
  const due = at + delay;
  async function launch(create: boolean, timer: boolean) {
    const worker = await startAdvisoryService({ ...options, create, followUps: { at: create ? at : due, timer } });
    onTestFinished(() => worker.stop());
    return worker;
  }
  const first = await launch(true, false);
  const { ref } = (await first.read()).reviews![0]!;
  expect(await first.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  const pending = await first.suggest({
    lease: { scope: options.enrollments[0].scope, epoch: 0 }, request: "Check collection", subject: "Collect the photographs",
    citations: [], nextStep: "Check the collection point.",
    change: { action: "save", requestId: "collection", expectedRevision: 0,
      assertion: { kind: "commitment", owner: "user", status: "open" },
      followUp: { kind: "checkpoint" }, due: { from: due, until: at + 2 * day } },
  });
  expect((await first.review(pending.proposal!.ref, () => true)).status).toBe("saved");
  const prior = await first.health();
  process.kill(first.pid, "SIGKILL");
  await first.exited;
  await expect(first.health()).rejects.toThrow("stopped");
  const held = await launch(false, false);
  expect(await held.health()).toMatchObject({ mode: "blocked", lastSuccess: at });
  expect((await held.read()).reviews![0]!.nextAt).toBe(due);
  expect(await held.inbox()).toEqual([]);
  await held.stop();
  const starts = await Promise.allSettled([launch(false, true), launch(false, true)]);
  const owners = starts.filter(result => result.status === "fulfilled");
  expect(owners).toHaveLength(1);
  const owner = owners[0]!.value;
  expect(await owner.health()).toEqual({ protocol: 1, epoch: expect.not.stringMatching(prior.epoch),
    mode: "ready", coverage: "synthetic", lastSuccess: due });
  expect(await owner.adjustReview({ ref, action: "enable" }, () => true)).toBe(false);
  const items = await owner.inbox();
  expect(items).toMatchObject([{ title: "Collect the photographs" }]);
  await owner.stop();
  expect(await (await launch(false, true)).inbox()).toEqual(items);
});
