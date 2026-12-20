import { fork } from "node:child_process";
import { once } from "node:events";
import { catalogAt, baseCatalog, catalogStatus } from "../src/assistant/automation-catalog.ts";
import { ledger } from "../src/assistant/automation-ledger.ts";
import { switchCatalog } from "../src/assistant/automation-upgrade.ts";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { recoverWatch, runWatch, watchHistory, watchLimits } from "../src/assistant/automation-run.ts";
import type { Observation, RunStore, Watch, WatchPort } from "../src/assistant/automation-watch.ts";

let root: string;
let store: RunStore;
let watch: Watch;
let source: Observation | undefined;
let now: number;
let port: WatchPort;
const clock = () => now;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "watch-"));
  store = { path: join(root, "private.db"), create: true, key: randomBytes(32) };
  now = Date.parse("2026-03-20T08:00:00Z");
  source = { revision: 1, waiting: true };
  watch = { owner: "owner", id: "rule", revision: 1, authority: "grant", target: "review", project: "project",
    generation: 1, workflowDigest: "digest", trigger: { kind: "change" }, nextRun: null, expiresAt: now + 60 * 86400000 };
  port = { current: async work => work(watch), observe: async () => source };
});
afterEach(() => rm(root, { recursive: true, force: true }));

const wake = { kind: "change", revision: 1 } as const;
it("fences an observation across catalog activation", async () => {
  let reads = 0;
  port.observe = async () => {
    if (++reads === 2) await upgrade();
    return source;
  };
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  expect((await watchHistory(store, port, clock))?.receipts).toHaveLength(0);
});

const rule = () => ({ watch, paused: false, wake });
const candidate = () => ({ ...structuredClone(baseCatalog), version: 2 });
const upgrade = () => switchCatalog(store, 0, candidate(), [rule()], clock);

it("compares grants and filters without dropping malformed or paused siblings", async () => {
  const target = candidate();
  target.actions[0]!.grant = "all";
  target.actions[1]!.condition = "all";
  const sibling: Watch = { ...watch, id: "paused", trigger: { kind: "local", days: "daily", time: "09:00", zone: "UTC" }, nextRun: now };
  const results = await switchCatalog(store, 0, target, [
    rule(), { watch: sibling, paused: true, wake: { kind: "clock" } },
    { watch: { ...sibling, authority: "", id: "broken" }, paused: false, wake: { kind: "clock" } },
    { watch: { ...sibling, id: "filtered", trigger: { kind: "interval", intervalMs: 86400000 } }, paused: false, wake: { kind: "clock" } },
  ], clock);
  expect(results.outcomes).toMatchObject([
    { reason: expect.stringContaining("permissions") }, { paused: true, nextRun: now, dryRun: "clock:" + now },
    { reason: expect.stringContaining("invalid") }, { reason: expect.stringContaining("condition") },
  ]);
  port.observe = async () => { throw Error("unexpected read"); };
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  expect((await watchLimits(store, port, clock))?.version).toBe(0);
  expect((await ledger(store)(tx => catalogStatus(tx, sibling))).reason).toBeUndefined();
});

it("retains post-switch receipts and budget through two rollbacks", async () => {
  const first = await upgrade();
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
  const limits = await watchLimits(store, port, clock);
  const second = await switchCatalog(store, 1, { version: 3, actions: [] }, [rule()], clock);
  expect(second.outcomes[0]!.reason).toContain("unavailable");
  const back = await switchCatalog(store, 2, "rollback", [rule()], clock);
  const initial = await switchCatalog(store, 3, "rollback", [rule()], clock);
  expect(back.target).toEqual(first.target);
  expect(initial.target).toEqual(baseCatalog);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  expect(await watchLimits(store, port, clock)).toEqual(limits);
  expect((await watchHistory(store, port, clock))?.receipts).toHaveLength(1);
  expect((await ledger(store)(tx => catalogAt(tx))).epoch).toBe(4);
  console.info(JSON.stringify({ first, second, back, initial }));
});

it("rejects stale activation and duplicate actions and checks current expiry on rollback", async () => {
  const target = candidate();
  target.actions.push(target.actions[0]!);
  await expect(switchCatalog(store, 0, target, [], clock)).rejects.toThrow("Invalid");
  await upgrade();
  await expect(upgrade()).rejects.toThrow("Stale");
  now = watch.expiresAt;
  const back = await switchCatalog(store, 1, "rollback", [rule()], clock);
  expect(back.outcomes[0]!.reason).toContain("expired");
});

it.each(["staged", "uncommitted", "committed"] as const)("reopens after %s process exit", async boundary => {
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
  const before = await readdir(root);
  const child = fork(new URL("./helpers/automation-upgrade-worker.ts", import.meta.url), [], {
    execArgv: ["--experimental-strip-types"], env: { HOME: root, TMPDIR: root },
  });
  const exit = once(child, "exit");
  child.send({ path: store.path, syntheticKey: store.key.toString("hex"), watch, now, boundary });
  expect(await exit).toEqual([{ staged: 71, uncommitted: 72, committed: 73 }[boundary], null]);
  store.create = false;
  const during = await readdir(root);
  const status = await ledger(store)(tx => catalogStatus(tx, watch));
  expect(status.epoch).toBe(boundary === "committed" ? 1 : 0);
  expect(!!status.reason).toBe(boundary === "committed");
  expect((await watchHistory(store, port, clock))?.receipts).toHaveLength(1);
  if (status.epoch === 0) await upgrade();
  else await switchCatalog(store, 1, "rollback", [rule()], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  expect(await readdir(root)).toEqual(before);
  console.info(JSON.stringify({ boundary, before, during, after: await readdir(root), status }));
});

it("retains a scheduled cursor and quarantines an inconsistent receipt on rollback", async () => {
  watch.trigger = { kind: "interval", intervalMs: 86400000 };
  watch.nextRun = now;
  const tick = { kind: "clock" } as const;
  const scheduled = { watch, wake: tick, paused: false };
  expect(await runWatch(store, port, tick, clock)).toBe("committed");
  const upgrade = await switchCatalog(store, 0, candidate(), [scheduled], clock);
  expect(upgrade.outcomes[0]?.nextRun).toBe(now + 86400000);
  await ledger(store)(tx => tx.run("UPDATE private_runs SET occurrence = 'change:1'"));
  const back = await switchCatalog(store, 1, "rollback", [scheduled], clock);
  expect(back.outcomes[0]?.reason).toContain("receipts");
  now += 86400000;
  expect(await runWatch(store, port, tick, clock)).toBe("skipped");
});

it("retains a staged pause until an explicit revision change", async () => {
  await switchCatalog(store, 0, candidate(), [{ ...rule(), paused: true }], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  await switchCatalog(store, 1, "rollback", [rule()], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  watch.revision++;
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
});

it("isolates missing watch payload without assigning an owner", async () => {
  const invalid = { ...rule(), watch: null as unknown as Watch };
  const result = await switchCatalog(store, 0, candidate(), [rule(), invalid], clock);
  expect(result.outcomes).toMatchObject([{ paused: false }, { owner: null, id: null, paused: true }]);
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
});

it("checks future malformed local schedules before a replacement becomes due", async () => {
  watch.trigger = { kind: "local", days: "daily", time: "99:99", zone: "UTC" };
  watch.original = now;
  watch.nextRun = now + 1000;
  const entry = { watch, paused: false, wake: { kind: "clock" as const } };
  const result = await switchCatalog(store, 0, candidate(), [entry], clock);
  expect(result.outcomes[0]?.paused).toBe(true);
});

it("detects interval cursor rewind", async () => {
  watch.trigger = { kind: "interval", intervalMs: 86400000 };
  watch.nextRun = now;
  const tick = { kind: "clock" } as const;
  expect(await runWatch(store, port, tick, clock)).toBe("committed");
  await ledger(store)(tx => tx.run("UPDATE private_runs SET nextRun = ?", [now]));
  const result = await switchCatalog(store, 0, candidate(), [{ watch, paused: false, wake: tick }], clock);
  expect(result.outcomes[0]?.reason).toContain("receipts");
});

it("keeps a missing prior watch blocked and resumes only a new revision", async () => {
  await upgrade();
  const invalid = { ...rule(), watch: null as unknown as Watch };
  const migrated = await switchCatalog(store, 1, { ...candidate(), version: 3 }, [invalid], clock);
  expect(migrated.outcomes[0]).toMatchObject({ owner: null, paused: true });
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  watch.revision++;
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
});

it("allows automatic recovery on the same revision", async () => {
  await runWatch(store, port, { ...wake, chain: [watch.id] }, clock);
  const state = await watchLimits(store, port, clock);
  expect(state?.pause).toBe("cycle");
  expect((await upgrade()).outcomes[0]?.paused).toBe(true);
  expect(await recoverWatch(store, port, state!, clock)).toBe(true);
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
});

it.each(["null", "future", "omitted"])("preserves a confirmed pause through a %s revision on rollback", async damage => {
  await switchCatalog(store, 0, candidate(), [{ ...rule(), paused: true }], clock);
  const broken = damage === "future" ? { ...watch, revision: 99, authority: "" }
    : { ...watch, revision: null as unknown as number };
  await switchCatalog(store, 1, { ...candidate(), version: 3 },
    damage === "omitted" ? [] : [{ ...rule(), watch: broken }], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  await switchCatalog(store, 2, "rollback", [rule()], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  watch.revision++;
  await switchCatalog(store, 3, "rollback", [rule()], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
});

it.each(["action", "grant", "condition"] as const)("keeps the first pause when the %s changes", async field => {
  const target = candidate();
  if (field === "action") target.actions = target.actions.filter(a => a.trigger !== "change");
  else target.actions[0]![field] = "all";
  const first = await switchCatalog(store, 0, target, [{ ...rule(), paused: true }], clock);
  expect(first.outcomes[0]?.reason).toBeTruthy();
  await switchCatalog(store, 1, "rollback", [rule()], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
});

it("does not advance a manual pause for a malformed unsupported rule", async () => {
  const staged = { ...rule(), paused: true };
  await switchCatalog(store, 0, candidate(), [staged], clock);
  const damaged = { ...staged, watch: { ...watch, revision: 99 }, wake: { kind: "clock" as const } };
  await switchCatalog(store, 1, { version: 3, actions: [] }, [damaged], clock);
  watch.revision++;
  await switchCatalog(store, 2, "rollback", [rule()], clock);
  expect(await runWatch(store, port, wake, clock)).toBe("committed");
});
