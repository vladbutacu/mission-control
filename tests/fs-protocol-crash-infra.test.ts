// Conformance suite for docs/specs/fs-protocol.md: concurrency, process kill, restart recovery, steal race.
// Takes about 4 s, so it stays in the default run; no timing is asserted except "well under 30 s".
import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  IMPLEMENTATIONS, deadPid, makeRoot, readLines, runDriver, waitForFile, type FsProtocolImplementation
} from "./helpers/fs-protocol.ts";

describe.each(IMPLEMENTATIONS)("fs protocol crash conformance: $name", (impl: FsProtocolImplementation) => {
  let root: string;
  let cleanup: () => Promise<void>;
  let seq = 0;

  beforeAll(async () => {
    ({ root, cleanup } = await makeRoot());
  });
  afterAll(() => cleanup());

  const fresh = (): { rel: string; abs: string; lock: string; dir: string } => {
    const rel = `data/state/crash-${seq++}.json`;
    return { rel, abs: path.join(root, rel), lock: path.join(root, `${rel}.lock`), dir: path.join(root, "data/state") };
  };
  const exited = (child: ChildProcess): Promise<void> =>
    new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("close", () => resolve())));

  it("loses no update when several processes increment the same record", async () => {
    const { rel, abs, lock } = fresh();
    const runs = Array.from({ length: 6 }, () => runDriver(impl, "update", { root, file: rel, key: "n", repeat: 8 }));
    const answers = await Promise.all(runs.map((run) => run.result));
    expect(answers.map((a) => a.ok)).toEqual(Array(6).fill(true));
    expect(JSON.parse(await readFile(abs, "utf8"))).toEqual({ n: 48 });
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never lets two holders inside the lock at once", async () => {
    const { rel } = fresh();
    const log = path.join(root, `${rel}.log`);
    const runs = Array.from({ length: 4 }, () => runDriver(impl, "withLock", { root, file: rel, holdMs: 40, logFile: log }));
    expect((await Promise.all(runs.map((run) => run.result))).map((a) => a.ok)).toEqual(Array(4).fill(true));
    const events = (await readLines(log)).map((line) => line.split(" "));
    expect(events).toHaveLength(8);
    for (let i = 0; i < events.length; i += 2) {
      expect(events[i]?.[0]).toBe("enter");
      expect(events[i + 1]).toEqual(["exit", events[i]?.[1]]);
    }
  });

  it("publishes no lock when a writer dies before writing owner metadata", async () => {
    const { rel, abs, lock } = fresh();
    const ready = path.join(root, `${rel}.ready`);
    const args = { root, file: rel, key: "n" };
    const victim = runDriver(impl, "update", args, { FS_PROTOCOL_HANG_LOCK_WRITE: ready });
    try {
      await waitForFile(ready);
    } finally {
      victim.child.kill("SIGKILL");
      await victim.result;
    }
    expect(victim.child.signalCode).toBe("SIGKILL");
    await expect.soft(readFile(lock, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const started = Date.now();
    const next = await runDriver(impl, "update", args).result;
    expect(next).toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(JSON.parse(await readFile(abs, "utf8"))).toEqual({ n: 1 });
  });

  it("propagates a failed lock publication without retrying, entering or leaving files behind", async () => {
    const { rel, abs, dir } = fresh();
    const before = (await readdir(dir)).sort();
    const result = await runDriver(impl, "withLock", {
      root, file: rel, logFile: `${abs}.log`
    }, { FS_PROTOCOL_FAIL_LOCK_LINK: "1" }).result;
    expect(result).toMatchObject({ ok: false, code: "INJECTED_FAILURE" });
    expect((await readdir(dir)).sort()).toEqual(before);
  });

  it("recovers after a holder is killed inside the update: record intact, dead holder's lock reclaimed at once", async () => {
    const { rel, abs, lock } = fresh();
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, '{\n  "n": 5\n}\n');
    const ready = path.join(root, `${rel}.ready`);
    const victim = runDriver(impl, "update", { root, file: rel, key: "n", holdMs: 60_000, readyFile: ready });
    await waitForFile(ready);
    const holderPid = (JSON.parse(await readFile(lock, "utf8")) as { pid: number }).pid;
    expect(holderPid).toBe(victim.child.pid);
    const gone = exited(victim.child);
    victim.child.kill("SIGKILL");
    await gone;

    expect(await readFile(abs, "utf8")).toBe('{\n  "n": 5\n}\n');
    expect((await stat(lock)).isFile()).toBe(true); // a kill leaves the lock behind

    const started = Date.now();
    const next = await runDriver(impl, "update", { root, file: rel, key: "n" }).result;
    expect(next.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000); // well under the 30 s age rule: pid liveness did it
    expect(JSON.parse(await readFile(abs, "utf8"))).toEqual({ n: 6 });
  });

  it("a reader never sees a torn record while a writer replaces it in a loop (atomic replace)", async () => {
    const { rel, abs } = fresh();
    const data = { payload: "é".repeat(500_000), list: Array.from({ length: 2000 }, (_, k) => k) };
    expect((await runDriver(impl, "writeJson", { root, file: rel, data }).result).ok).toBe(true);
    const writer = runDriver(impl, "writeJson", { root, file: rel, data, repeat: 100_000 });
    await new Promise((resolve) => setTimeout(resolve, 300)); // let the loop start
    let reads = 0;
    const until = Date.now() + 1_500;
    while (Date.now() < until) {
      const parsed = JSON.parse(await readFile(abs, "utf8")) as typeof data; // an in-place write shows empty or partial text here
      expect(parsed.payload).toHaveLength(500_000);
      reads++;
    }
    expect(reads).toBeGreaterThan(20);
    const gone = exited(writer.child);
    writer.child.kill("SIGKILL");
    await gone;
  }, 30_000);

  it("a writer killed at random moments leaves a whole record", async () => {
    const { rel, abs } = fresh();
    const data = { payload: "é".repeat(200_000), list: Array.from({ length: 2000 }, (_, k) => k) };
    expect((await runDriver(impl, "writeJson", { root, file: rel, data }).result).ok).toBe(true);
    for (let round = 0; round < 6; round++) {
      const writer = runDriver(impl, "writeJson", { root, file: rel, data, repeat: 100_000 });
      await new Promise((resolve) => setTimeout(resolve, 150 + round * 37));
      const gone = exited(writer.child);
      writer.child.kill("SIGKILL");
      await gone;
      const parsed = JSON.parse(await readFile(abs, "utf8")) as typeof data;
      expect(parsed.payload).toHaveLength(200_000);
      expect(parsed.list).toHaveLength(2000);
    }
  }, 60_000);

  it(
    "kill between temp write and rename: target unchanged, temp <file>.<pid>.<ms>.<rand>.tmp leaks (known gap)",
    async () => {
      const { rel, abs, dir } = fresh();
      await mkdir(dir, { recursive: true });
      await writeFile(abs, '{\n  "old": true\n}\n');
      const hung = path.join(root, `${rel}.hung`);
      const run = runDriver(impl, "writeJson", { root, file: rel, data: { new: true } }, { FS_PROTOCOL_HANG_RENAME: hung });
      await waitForFile(hung);
      const base = path.basename(rel);
      const temps = (await readdir(dir)).filter((name) => name.endsWith(".tmp") && name.startsWith(`${base}.`));
      expect(temps).toHaveLength(1);
      const match = /^crash-\d+\.json\.(\d+)\.(\d{13})\.([a-z0-9]+)\.tmp$/.exec(temps[0] as string);
      expect(match?.[1]).toBe(String(run.child.pid));
      expect(await readFile(abs, "utf8")).toBe('{\n  "old": true\n}\n');

      const gone = exited(run.child);
      run.child.kill("SIGKILL");
      await gone;
      expect(await readFile(abs, "utf8")).toBe('{\n  "old": true\n}\n');
      expect((await readdir(dir)).filter((name) => name.endsWith(".tmp") && name.startsWith(`${base}.`))).toEqual(temps);
      expect(await readFile(path.join(dir, temps[0] as string), "utf8")).toBe('{\n  "new": true\n}\n');
    }
  );

  it(
    "stale-lock steal race: a waiter that judged a lock stale cannot remove a live lock taken after it",
    async () => {
      const { rel, lock } = fresh();
      await mkdir(path.dirname(lock), { recursive: true });
      await writeFile(lock, `${JSON.stringify({ pid: await deadPid(), acquiredAt: Date.now(), owner: "dead" })}\n`);
      const log = path.join(root, `${rel}.log`);
      const gate = path.join(root, `${rel}.gate`);
      const ready = path.join(root, `${rel}.ready`);
      const release = path.join(root, `${rel}.release`);
      const waiter = { root, file: rel, logFile: log, readyFile: ready, gateFile: release };

      // B reads the stale lock, decides to remove it, and stalls just before the removal.
      const b = runDriver(impl, "withLock", waiter, { FS_PROTOCOL_GATE_RM: gate });
      let a: ReturnType<typeof runDriver> | undefined;
      try {
        await waitForFile(`${gate}.waiting`);
        const probe = runDriver(impl, "withLock", { root, file: rel, lockOptions: { maxAttempts: 2 } });
        expect(await probe.result).toMatchObject({ ok: false, code: "LOCK_TIMEOUT" });

        a = runDriver(impl, "withLock", waiter);
        // Once B removes the stale file, either waiter can win the next exclusive create.
        await writeFile(gate, "go");
        await waitForFile(ready);
        const holder = (await readLines(log))[0]?.split(" ")[1];
        const pids = [String(a.child.pid), String(b.child.pid)];
        expect(pids).toContain(holder);
        const other = pids.find((pid) => pid !== holder);
        await writeFile(release, "go");
        expect(await Promise.all([a.result, b.result])).toMatchObject([{ ok: true }, { ok: true }]);
        expect(await readLines(log)).toEqual([`enter ${holder}`, `exit ${holder}`, `enter ${other}`, `exit ${other}`]);
      } finally {
        b.child.kill();
        a?.child.kill();
        await Promise.all([b.result, a?.result]);
      }
    }
  );
});
