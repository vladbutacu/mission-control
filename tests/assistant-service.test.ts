import { withTransaction } from "../src/core/storage/transactions.ts";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, realpath, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";

const mac = it.runIf(process.platform === "darwin");
const change = { id: "m1", revision: 1, text: "Synthetic arrival", proposal: "Review the arrival" };
const advice = [{ id: change.id, note: change.proposal }];

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mc-advisory-")));
  const key = randomBytes(32);
  const options = { enabled: true, root, key, create: false } as const;
  const workers: Awaited<ReturnType<typeof startAdvisoryService>>[] = [];
  onTestFinished(async () => {
    for (const worker of workers) await worker.stop();
    key.fill(0);
    await rm(root, { recursive: true, force: true });
  });
  async function launch(create = false) {
    const worker = await startAdvisoryService({ ...options, create });
    workers.push(worker);
    return worker;
  }
  return { launch, options, db: join(root, "advice.db") };
}

mac("restores one proposal across two independent worker restarts", async () => {
  const { launch } = await fixture();
  const epochs = new Set();
  for (let i = 0; i < 3; i++) {
    const worker = await launch(i === 0);
    expect(worker.pid).not.toBe(process.pid);
    epochs.add((await worker.health()).epoch);
    if (i === 0) await worker.submit(change);
    await expect(worker.inbox()).resolves.toEqual(advice);
    const previous = await worker.health();
    expect(previous).toEqual({ epoch: expect.any(String), protocol: 1, mode: "ready",
      coverage: "synthetic", lastSuccess: expect.any(Number) });
    await expect(worker.submit(change)).resolves.toEqual(previous);
    await worker.stop();
    await expect(worker.inbox()).rejects.toThrow("stopped");
  }
  expect(epochs.size).toBe(3);
});

mac("recovers a committed input if the worker dies while advice is pending", async () => {
  const { launch, db, options } = await fixture();
  const worker = await launch(true);
  const before = await readFile(db);
  const interrupted = expect(worker.submit({ ...change, delayMs: 4000 })).rejects.toThrow("locked");
  await expect.poll(async () => !(await readFile(db)).equals(before) &&
    !(await readdir(options.root)).includes("advice.db-journal")).toBe(true);
  process.kill(worker.pid, "SIGKILL");
  await interrupted;
  await worker.exited;
  const resumed = await launch();
  await expect(resumed.inbox()).resolves.toEqual(advice);
});

mac("denies a second owner and incompatible reads while keeping the first Inbox available", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.submit(change);
  await expect(launch()).rejects.toThrow("locked");
  for (const version of [0, 2]) await expect(worker.inbox(version)).rejects.toThrow("Restart");
  await expect(worker.inbox()).resolves.toEqual(advice);
});

mac("blocks unavailable advice across restart and replaces stale output on recovery", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const { lastSuccess } = await worker.submit(change);
  await expect(worker.submit({ ...change, revision: 2, proposal: null })).resolves.toMatchObject({ mode: "blocked" });
  await worker.stop();
  const resumed = await launch();
  await expect(resumed.health()).resolves.toMatchObject({ mode: "blocked", lastSuccess });
  await expect(resumed.inbox()).resolves.toEqual([]);
  await expect(resumed.submit({ ...change, revision: 3, proposal: "Updated" })).resolves.toMatchObject({ mode: "ready" });
  await expect(resumed.inbox()).resolves.toEqual([{ id: change.id, note: "Updated" }]);
});

mac("rejects overrides, wrong keys and lost or unprotected stores without replacement", async () => {
  const { launch, options, db } = await fixture();
  await expect(launch()).rejects.toThrow("locked");
  const invalid = { ...options, create: true, endpoint: "untrusted.invalid" };
  await expect(startAdvisoryService(invalid)).rejects.toThrow("locked");
  await expect(startAdvisoryService({ ...options, create: true, key: Buffer.alloc(0) })).rejects.toThrow("locked");
  expect(await readdir(options.root)).toEqual([]);
  const worker = await launch(true);
  await worker.submit(change);
  await worker.stop();
  for (const name of await readdir(options.root)) {
    const path = join(options.root, name);
    expect((await stat(path)).mode & 0o077).toBe(0);
    const bytes = await readFile(path);
    for (const needle of [change.text, change.proposal, options.key, options.key.toString("hex"), "SQLite format"]) {
      expect(bytes.includes(needle)).toBe(false);
    }
  }
  const bytes = await readFile(db);
  await expect(startAdvisoryService({ ...options, key: randomBytes(32) })).rejects.toThrow("locked");
  await chmod(db, 0o644);
  await expect(launch()).rejects.toThrow("locked");
  expect((await readFile(db)).equals(bytes)).toBe(true);
  await unlink(db);
  await expect(launch()).rejects.toThrow("locked");
  await expect(launch(true)).rejects.toThrow("locked");
  await expect(stat(db)).rejects.toMatchObject({ code: "ENOENT" });
});

mac("rejects stale and conflicting revisions after restart without losing the correction", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.submit(change);
  const corrected = { ...change, revision: 2, proposal: "Correction" };
  const last = await worker.submit(corrected);
  await worker.stop();
  const resumed = await launch();
  for (const rejected of [change, { ...corrected, text: "Other" }, { ...change, revision: 2 }]) {
    await expect(resumed.submit(rejected)).rejects.toThrow("revision");
  }
  for (const revision of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(resumed.submit({ ...change, revision })).rejects.toThrow();
  }
  await expect(resumed.submit(corrected)).resolves.toMatchObject({ lastSuccess: last.lastSuccess });
  await expect(resumed.inbox()).resolves.toEqual([{ id: change.id, note: corrected.proposal }]);
});

mac("retains blocked coverage until every unavailable change has a higher revision", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  for (const id of ["a", "b", "c"]) await worker.submit({ ...change, id, proposal: null });
  await expect(worker.submit(change)).resolves.toMatchObject({ mode: "blocked" });
  await worker.stop();
  const resumed = await launch();
  for (const id of ["c", "a", "b"]) {
    await expect(resumed.submit({ ...change, id })).rejects.toThrow("revision");
    await expect(resumed.submit({ ...change, id, revision: 2 })).resolves.toMatchObject({
      mode: id === "b" ? "ready" : "blocked",
    });
  }
  expect(await resumed.inbox()).toHaveLength(4);
});

mac("drains multiple recovery batches without retrying blocked changes", async () => {
  const { launch, db, options } = await fixture();
  const worker = await launch(true);
  await worker.submit({ ...change, proposal: null });
  await worker.stop();
  await withTransaction({ path: db, key: options.key, create: false, migrations: [async () => {}] }, async tx => {
    await tx.run(`CREATE TRIGGER blocked_guard BEFORE UPDATE ON changes WHEN old.status='blocked'
      BEGIN SELECT RAISE(ABORT, 'unexpected retry'); END`);
    for (let i = 0; i < 35; i++) {
      await tx.run("INSERT INTO changes(id,revision,text,proposal,status) VALUES (?,1,?,?,'pending')",
        ["item-" + i, "Input " + i, "Advice " + i]);
    }
  });
  const resumed = await launch();
  await expect(resumed.health()).resolves.toMatchObject({ mode: "blocked" });
  expect(await resumed.inbox()).toHaveLength(35);
  await resumed.submit({ ...change, id: "another" });
  expect(await resumed.inbox()).toHaveLength(36);
});

mac("captures the validated revision before the caller reuses the submit object", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  const buffer = { ...change };
  const submission = worker.submit(buffer);
  Object.assign(buffer, { revision: 2, proposal: "Second update" });
  await submission;
  await expect(worker.inbox()).resolves.toEqual(advice);
  await worker.submit(buffer);
  await expect(worker.inbox()).resolves.toEqual([{ id: change.id, note: "Second update" }]);
  await expect(worker.submit({ ...buffer, extra: true } as typeof buffer)).rejects.toThrow("Invalid synthetic change");
});
