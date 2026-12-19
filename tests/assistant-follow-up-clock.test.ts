import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openMemory, registerMemory } from "../src/assistant/service/memory/store.ts";
import { registerLifecycle, type Source } from "../src/assistant/service/lifecycle.ts";
import { reviews } from "../src/assistant/service/reviews.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";

const sibling = { ...scope, account: "studio" };
async function setup(two = false) {
  const { options } = await fixture();
  const extra = { scope: sibling, key: randomBytes(32) };
  onTestFinished(() => { extra.key.fill(0); });
  const enrollments = two ? [...options.enrollments, extra] : [...options.enrollments];
  const sources: Source[] = enrollments.map(({ scope }) => ({ scope, epoch: 0, state: "active" }));
  let at = 10;
  let crossing: number | undefined;
  const memory = await withTransaction({ path: join(options.root, "registry.db"), key: options.key,
    migrations: [registerMemory, registerLifecycle], create: true,
  }, tx => openMemory(tx, options.root, options.key, true, enrollments, () => {
    const sampled = at;
    if (crossing !== undefined) at = crossing;
    crossing = undefined;
    return sampled;
  }, false, true));
  const service = reviews(memory, async () => sources, { now: () => at, automatic: true, timer: true });
  for (const { ref } of (await service.read()).schedules) {
    expect(await service.adjust({ ref, action: "enable" }, async () => true)).toBe(true);
  }
  async function add(subject: string, from: number, expectedRevision = 0) {
    const lease = { scope: two ? sibling : scope, epoch: 0 };
    const input = {
      lease, request: "Track " + subject, subject, citations: [], nextStep: "Review the plan",
      change: { action: "save" as const, requestId: subject, expectedRevision, due: { from, until: from > 200 ? from + 100 : 200 },
        assertion: { kind: "commitment" as const, owner: "user" as const, status: "open" as const },
        followUp: { kind: "checkpoint" as const } },
    };
    const proposal = await memory.advisory(input, subject, undefined);
    expect(proposal.status).toBe("ready");
    expect((await memory.advisory(input, subject, proposal)).status).toBe("saved");
    await service.changed();
  }
  return { service, add, time(start: number, end?: number) { at = start; crossing = end; } };
}

it("reconciles deadlines crossed during a wake before returning a snapshot", async () => {
  const { service, add, time } = await setup();
  await add("First", 100);
  await add("Second", 101, 1);
  time(100, 101);
  await service.wake();
  expect((await service.read()).items.map(row => row.title)).toEqual(["First", "Second"]);
  time(199, 200);
  expect((await service.read()).items).toEqual([]);
});

it("preserves another enrollment’s pending alarm across a schedule change", async () => {
  const { service, add, time } = await setup(true);
  await add("Check", 100);
  const { ref } = (await service.read()).schedules[0]!;
  time(100);
  expect(await service.adjust({ ref, action: "pause" }, async () => true)).toBe(true);
  if (service.delay() === 0) await service.wake();
  expect((await service.read()).items.map(row => row.title)).toEqual(["Check"]);
});

it("rolls back a confirmation crossing the cutoff without stopping future checks", async () => {
  const { service, add, time } = await setup();
  await add("First", 100);
  time(100);
  await service.wake();
  const ref = (await service.read()).items[0]!.followUp.ref;
  time(199, 200);
  expect(await service.adjust({ ref, action: "handled" }, async () => true)).toBe(false);
  await service.wake();
  expect((await service.read()).items).toEqual([]);
  await add("Another", 250, 1);
});
