import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { baseCatalog } from "../src/assistant/automation-catalog.ts";
import { records, reviewWatch } from "../src/assistant/automation-grant.ts";
import { switchCatalog } from "../src/assistant/automation-upgrade.ts";
import { simulatedStart } from "../src/shared/assistant-simulation.ts";
import { lifecycleFixture, reference } from "./helpers/assistant-lifecycle.ts";

let fixture: Awaited<ReturnType<typeof lifecycleFixture>>;
beforeEach(async () => {
  fixture = await lifecycleFixture();
  await fixture.activate();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fixture?.cleanup();
});

function installed() {
  const { root, sessionId } = fixture;
  const entry = records(root, sessionId).history.at(-1)!;
  return [{ watch: reviewWatch(sessionId, entry), paused: entry.mode === "paused", wake: { kind: "clock" as const } }];
}
const removed = { version: 2, actions: baseCatalog.actions.filter(a => a.trigger !== "local") };
const clock = () => simulatedStart;

it("shows an unavailable action in the same inventory and never offers a futile retry", async () => {
  const { read, post } = fixture.open();
  const original = (await read()).lifecycle;
  const { body: proposal } = await post({ operation: "preview", reference: reference(original),
    change: { operation: "reschedule", time: "15:00" } }).expect(200);
  await switchCatalog(fixture.store, 0, removed, installed(), clock);
  const current = (await fixture.open().read()).lifecycle;
  expect(current).toMatchObject({ state: "attention", nextRun: null, allowed: ["retire"], id: original.id });
  expect(current.reason).toContain("Inbox");
  expect(current.reason).not.toContain("private.inbox");
  await post({ operation: "confirm", confirmationId: proposal.confirmationId, quote: proposal.quote }).expect(409);
  await switchCatalog(fixture.store, 1, "rollback", installed(), clock);
  const restored = (await read()).lifecycle;
  expect(restored).toMatchObject({ state: "active", nextRun: original.nextRun, revision: original.revision });
  expect(restored.snapshot).not.toBe(original.snapshot);
  await post({ operation: "preview", reference: reference(original), change: { operation: "pause" } }).expect(409);
});

it("retains a manual pause across two changes and respects withdrawal on rollback", async () => {
  const { read, post } = fixture.open();
  const first = (await read()).lifecycle;
  const { body: proposal } = await post({ operation: "preview", reference: reference(first),
    change: { operation: "pause" } }).expect(200);
  await post({ operation: "confirm", confirmationId: proposal.confirmationId, quote: proposal.quote }).expect(200);
  await switchCatalog(fixture.store, 0, { ...baseCatalog, version: 2 }, installed(), clock);
  expect((await read()).lifecycle).toMatchObject({ state: "paused", nextRun: null });
  await switchCatalog(fixture.store, 1, { ...removed, version: 3 }, installed(), clock);
  expect((await read()).lifecycle).toMatchObject({ state: "attention", nextRun: null, allowed: ["retire"] });
  await switchCatalog(fixture.store, 2, "rollback", installed(), clock);
  expect((await read()).lifecycle).toMatchObject({ state: "paused", nextRun: null });
  await fixture.save("sam-automation-grant", { ...fixture.grant, generation: 2 });
  await switchCatalog(fixture.store, 3, "rollback", installed(), clock);
  expect((await fixture.open().read()).lifecycle).toMatchObject({ state: "revoked", nextRun: null, allowed: [] });
});

it.each([
  { label: "available", rollback: false, target: { ...baseCatalog, version: 2 }, state: "paused" },
  { label: "restored", rollback: true, target: { ...baseCatalog, version: 2 }, state: "paused" },
  { label: "removed", rollback: true, target: removed, state: "attention" },
])("retains a staged pause when an action is $label until a confirmed resume", async ({ target, state, rollback }) => {
  const { read, post } = fixture.open();
  const staged = installed().map(rule => ({ ...rule, paused: true }));
  await switchCatalog(fixture.store, 0, target, staged, clock);
  expect((await read()).lifecycle).toMatchObject({ state, nextRun: null });
  if (rollback) await switchCatalog(fixture.store, 1, "rollback", installed(), clock);
  const paused = (await fixture.open().read()).lifecycle;
  expect(paused).toMatchObject({ state: "paused", nextRun: null });
  const { body: proposal } = await post({ operation: "preview", reference: reference(paused),
    change: { operation: "resume" } }).expect(200);
  expect((await read()).lifecycle.state).toBe("paused");
  await post({ operation: "confirm", confirmationId: proposal.confirmationId, quote: proposal.quote }).expect(200);
  expect((await read()).lifecycle).toMatchObject({ state: "active", revision: paused.revision + 1 });
});
