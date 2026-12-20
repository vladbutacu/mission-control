import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { createMemory, memoryAt, reviseMemory, type MemoryEvent } from "../src/assistant/memory-revisions.ts";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { once } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { expect, it, vi } from "vitest";
import { fact, fixture, goal, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");

// Instrument the actual sandboxed child. No hook or alternate clock is exposed by the service.
const harness = vi.hoisted(() => ({ source: "", child: undefined as ChildProcess | undefined }));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn(program: string, args: string[], options: SpawnOptions) {
    if (program === "/usr/bin/sandbox-exec" && harness.source) {
      const index = args.indexOf("--experimental-strip-types");
      if (index < 0) throw Error("Source worker required");
      args.splice(index, 0, "--import=data:text/javascript;base64," + Buffer.from(harness.source).toString("base64"));
    }
    harness.child = original.spawn(program, args, options);
    return harness.child;
  } };
});

const load = `
  import { createRequire } from "node:module";
  const prototype = createRequire(process.argv[1])("@journeyapps/sqlcipher").Database.prototype;
  const run = prototype.run;
`;

for (const stage of ["before", "after"]) {
  mac("kills the writer " + stage + " commit and replays exactly one change and job", async () => {
    const { launch } = await fixture();
    harness.source = load + `
      let armed = false;
      prototype.run = function(sql, params, done) {
        if (sql.startsWith("INSERT INTO evidence")) armed = true;
        if (armed && sql === "COMMIT") {
          if ("${stage}" === "before") process.kill(process.pid, "SIGKILL");
          return run.call(this, sql, params, function(error) {
            if (!error) process.kill(process.pid, "SIGKILL");
            done.call(this, error);
          });
        }
        return run.call(this, sql, params, done);
      };
    `;
    const worker = await launch(true);
    const exit = once(harness.child!, "exit");
    const prior = await worker.health();
    const command = { ...goal(0, "nursery"), expectedEpoch: 0, cursor: "opaque", progress: 5 };
    await expect(worker.memory(command)).resolves.toEqual({ status: "blocked" });
    expect(await exit).toEqual([null, "SIGKILL"]);
    await worker.exited;
    harness.source = "";
    const resumed = await launch();
    expect((await resumed.health()).epoch).not.toBe(prior.epoch);
    const due = { op: "due", scope } as const;
    const saved = { status: "ok", op: "due", revision: 1, epoch: 1, cursor: "opaque", progress: 5,
      jobs: [{ revision: 1, dueAt: 1 }], next: null };
    await expect(resumed.memory(due)).resolves.toEqual(stage === "before"
      ? { status: "ok", op: "due", revision: 0, epoch: 0, cursor: null, progress: 0, jobs: [], next: null }
      : saved);
    for (let i = 0; i < 2; i++) {
      await expect(resumed.memory(command)).resolves.toMatchObject({ status: "ok", epoch: 1, revision: 1 });
      await expect(resumed.memory(due)).resolves.toEqual(saved);
    }
    await expect(resumed.memory({ op: "inspect", scope, subject: "nursery" })).resolves.toMatchObject({
      items: [{ revision: 1, assertion: { status: "open" } }],
    });
  });
}

mac("locks, restarts across Amsterdam DST and expires each excerpt at exactly 720 hours", async () => {
  const { launch } = await fixture();
  const start = Date.parse("2026-03-15T12:00:00+01:00");
  const expiry = Date.parse("2026-04-14T13:00:00+02:00");
  harness.source = "Date.now = () => " + start;
  const worker = await launch(true);
  const quote = { op: "write", scope, event: { scope, subject: "session", requestId: "turn",
    expectedRevision: 0, from: start, until: null, assertion: { kind: "quote", speaker: "user", text: "excerpt" } } } as const;
  const inspect = { op: "inspect", scope, subject: "session" } as const;
  await expect(worker.memory(quote)).resolves.toMatchObject({ revision: 1 });
  await expect(worker.memory({ ...goal(1, "derived"), links: [{ kind: "supports", revision: 1 }] }))
    .resolves.toMatchObject({ revision: 2 });
  await expect(worker.memory(goal(2, "independent"))).resolves.toMatchObject({ revision: 3 });
  await worker.stop();
  await expect(worker.memory(inspect)).resolves.toEqual({ status: "blocked" });
  harness.source = "Date.now = () => " + (expiry - 1000);
  const earlier = await launch();
  for (let i = 0; i < 2; i++) {
    await expect(earlier.memory(inspect)).resolves.toMatchObject({
      items: [{ learnedAt: start, expiresAt: expiry, assertion: { text: "excerpt" } }],
    });
  }
  await expect(earlier.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [{ revision: 2 }, { revision: 3 }] });
  await earlier.stop();
  harness.source = "Date.now = () => " + expiry;
  const later = await launch();
  await expect(later.memory(inspect)).resolves.toMatchObject({ items: [] });
  await expect(later.memory({ ...inspect, knownAt: start, effectiveAt: start })).resolves.toMatchObject({ items: [] });
  await expect(later.memory({ ...inspect, subject: "derived" })).resolves.toMatchObject({ items: [] });
  await expect(later.memory({ op: "due", scope })).resolves.toMatchObject({ jobs: [{ revision: 3 }] });
  await expect(later.memory({ ...inspect, subject: "independent" })).resolves.toMatchObject({
    items: [{ revision: 3, assertion: { status: "open" } }],
  });
  await expect(later.memory({ op: "reverse", scope, revision: 1 })).resolves.toMatchObject({ links: [] });
  await expect(later.memory(quote)).resolves.toEqual({ status: "ok", op: "write", revision: 1, epoch: 1 });
});

mac("fails closed when the encryption binding is unavailable", async () => {
  const { launch } = await fixture();
  harness.source = `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@journeyapps/sqlcipher") throw Error("Unavailable");
      return next(specifier, context);
    } });
  `;
  await expect(launch(true)).rejects.toMatchObject({ status: "blocked" });
});

mac("blocks SQLITE_FULL without committing partial changes or fallback state", async () => {
  const { launch } = await fixture();
  harness.source = load + `
    prototype.run = function(sql, params, done) {
      if (!sql.startsWith("INSERT INTO evidence")) return run.call(this, sql, params, done);
      run.call(this, "PRAGMA max_page_count=1", [], error => {
        if (error) return done(error);
        run.call(this, sql, params, function(error) {
          if (error?.code === "SQLITE_FULL") {
            const send = process.send;
            process.send = message => send.call(process, { ...message, diagnostic: error.code });
          }
          done.call(this, error);
        });
      });
    };
  `;
  const worker = await launch(true);
  const initial = goal(0, "市".repeat(1024));
  const command = { ...initial, event: { ...initial.event, requestId: "large" } };
  const signals: unknown[] = [];
  harness.child!.on("message", data => signals.push(data));
  await expect(worker.memory(command)).resolves.toEqual({ status: "blocked" });
  expect(signals).toContainEqual({ diagnostic: "SQLITE_FULL", value: { status: "blocked" } });
  await worker.stop();
  harness.source = "";
  const resumed = await launch();
  await expect(resumed.memory({ op: "due", scope })).resolves.toMatchObject({ revision: 0, epoch: 0, jobs: [] });
  await expect(resumed.memory(command)).resolves.toMatchObject({ status: "ok", revision: 1, epoch: 1 });
});

mac("matches the disposable engine for calendar no-ops, time-limited exceptions and as-of reads", async () => {
  const { options, launch } = await fixture();
  const calendar = { kind: "calendar", occurrence: "date", version: "z", order: 2, observedAt: 1, status: "present" } as const;
  const events: MemoryEvent[] = [
    { ...fact(0, "").event, assertion: calendar },
    { ...fact(1, "").event, assertion: { ...calendar, observedAt: 2 } },
    { ...fact(1, "").event, requestId: "stale", assertion: { ...calendar, version: "zz", order: 1 } },
    { ...fact(1, "").event, requestId: "cancelled", assertion: { ...calendar, version: "a", order: 3, status: "cancelled" } },
    fact(2, "usual").event,
    { ...fact(3, "temporary").event, from: 6, until: 8 },
  ];
  let reference = createMemory(scope);
  for (const [i, event] of events.entries()) {
    harness.source = "Date.now = () => " + (i + 1);
    const worker = await launch(i === 0);
    reference = reviseMemory(reference, scope, event, i + 1);
    const command = { op: "write", scope, event, expectedEpoch: i, cursor: "cursor" + i, progress: i } as const;
    await expect(worker.memory(command)).resolves.toMatchObject({
      status: "ok", revision: reference.revisions.length, epoch: i + 1,
    });
    if (i === 1) {
      await expect(worker.memory({ ...command, cursor: "different" })).resolves.toEqual({ status: "conflict" });
    }
    await worker.stop();
  }
  harness.source = "Date.now = () => 10";
  const worker = await launch();
  for (const [knownAt, effectiveAt] of [[1, 1], [4, 4], [5, 6], [6, 6], [8, 8]] as const) {
    const expected = memoryAt(reference, scope, knownAt, effectiveAt).reverse().map(({ revision, assertion, learnedAt }) =>
      ({ revision, assertion, learnedAt }));
    await expect(worker.memory({ op: "inspect", subject: "plan", scope, knownAt, effectiveAt }))
      .resolves.toMatchObject({ items: expected, revision: 4, epoch: 6, progress: 5, cursor: "cursor5" });
  }
  await worker.stop();
  const path = join(options.root, (await readdir(options.root)).find(name => name.startsWith("memory-"))!);
  await withTransaction({ path, key: options.enrollments[0].key, create: false, migrations: [async () => {}, async () => {}] }, async tx => {
    const rows = await tx.all("SELECT * FROM receipts");
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row).toEqual({ request: expect.stringMatching(/^[a-f0-9]{64}$/),
      digest: expect.stringMatching(/^[a-f0-9]{64}$/), revision: expect.any(Number), epoch: expect.any(Number) });
    expect(await tx.all("SELECT count(*) AS total FROM evidence")).toEqual([{ total: 4 }]);
  });
});

mac("interrupted registration leaves an orphan blocked on both plain and enrolled startup", async () => {
  const { launch, options } = await fixture();
  harness.source = load + `
    let initializing = false;
    prototype.run = function(sql, params, done) {
      if (sql.startsWith("INSERT INTO control")) initializing = true;
      if (initializing && sql === "COMMIT") return run.call(this, sql, params, function(error) {
        if (!error) process.kill(process.pid, "SIGKILL");
        done.call(this, error);
      });
      return run.call(this, sql, params, done);
    };
  `;
  await expect(launch(true)).rejects.toMatchObject({ status: "blocked" });
  expect(harness.child?.signalCode).toBe("SIGKILL");
  harness.source = "";
  await expect(launch()).rejects.toMatchObject({ status: "blocked" });
  await expect(startAdvisoryService({ ...options, enrollments: [] })).rejects.toMatchObject({ status: "blocked" });
  await expect(startAdvisoryService({ ...options, enrollments: [{ ...options.enrollments[0], create: true }] }))
    .rejects.toMatchObject({ status: "blocked" });
});

mac("withholds a turn whose retention ends while a read commits", async () => {
  const { launch } = await fixture();
  harness.source = load + `
    let now = 2591999100;
    Date.now = () => now;
    const all = prototype.all;
    let reading = false;
    prototype.all = function(sql, params, done) {
      if (sql.includes("FROM evidence e WHERE") && sql.includes("e.subject=?4")) reading = true;
      return all.call(this, sql, params, done);
    };
    prototype.run = function(sql, params, done) {
      if (reading && sql === "COMMIT") now += 1000;
      return run.call(this, sql, params, done);
    };
  `;
  const worker = await launch(true);
  await expect(worker.memory({ op: "write", scope, event: { scope, subject: "session", requestId: "turn",
    expectedRevision: 0, from: 100, until: null, assertion: { kind: "quote", speaker: "user", text: "excerpt" } } }))
    .resolves.toMatchObject({ status: "ok" });
  const read = { op: "inspect", scope, subject: "session" } as const;
  await expect(worker.memory(read)).resolves.toEqual({ status: "blocked" });
  await worker.stop();
  harness.source = "Date.now = () => 2591999100";
  const earlier = await launch();
  await expect(earlier.memory(read)).resolves.toEqual({ status: "blocked" });
  await earlier.stop();
  harness.source = "Date.now = () => 2592000100";
  const expired = await launch();
  await expect(expired.memory(read)).resolves.toMatchObject({ items: [] });
});

mac("keeps an observed expiry across clock rollback and restart", async () => {
  const { launch } = await fixture();
  harness.source = "Date.now = () => 1";
  const worker = await launch(true);
  await expect(worker.memory({ op: "write", scope, event: { scope, subject: "session", requestId: "turn",
    expectedRevision: 0, from: 1, until: null, assertion: { kind: "quote", speaker: "user", text: "excerpt" } } }))
    .resolves.toMatchObject({ status: "ok" });
  await worker.stop();
  const read = { op: "inspect", scope, subject: "session" } as const;
  harness.source = "Date.now = () => 2592000001";
  const expired = await launch();
  await expect(expired.memory(read)).resolves.toMatchObject({ items: [], epoch: 1 });
  await expired.stop();
  harness.source = "Date.now = () => 2592000000";
  const rolledBack = await launch();
  await expect(rolledBack.memory(read)).resolves.toEqual({ status: "blocked" });
  await expect(rolledBack.memory({ op: "due", scope })).resolves.toEqual({ status: "blocked" });
});
