// Conformance suite for docs/specs/fs-protocol.md (lock, byte format, recovery rules).
// Every implementation in IMPLEMENTATIONS runs the same cases through a child-process driver.
// Crash and race cases live in fs-protocol-crash-infra.test.ts.
import { chmod, mkdir, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  IMPLEMENTATIONS, deadPid, makeRoot, readLines, runDriver, waitForFile, type FsProtocolImplementation
} from "./helpers/fs-protocol.ts";

describe.each(IMPLEMENTATIONS)("fs protocol conformance: $name", (impl: FsProtocolImplementation) => {
  let root: string;
  let cleanup: () => Promise<void>;
  let seq = 0;

  beforeAll(async () => {
    ({ root, cleanup } = await makeRoot());
  });
  afterAll(() => cleanup());

  /** A fresh record path per test, so cases never share lock or data files. */
  const fresh = (): { rel: string; abs: string; lock: string } => {
    const rel = `data/state/case-${seq++}.json`;
    return { rel, abs: path.join(root, rel), lock: path.join(root, `${rel}.lock`) };
  };
  const plantLock = async (lock: string, content: string, ageMs = 0): Promise<void> => {
    await mkdir(path.dirname(lock), { recursive: true });
    await writeFile(lock, content);
    if (ageMs) {
      const past = new Date(Date.now() - ageMs);
      await utimes(lock, past, past);
    }
  };
  const meta = (pid: number, acquiredAt: number): string => `${JSON.stringify({ pid, acquiredAt, owner: "planted" })}\n`;
  const quick = { maxAttempts: 4, retryDelayMs: 10 };
  const lockOnce = (rel: string, extra: Record<string, unknown> = {}) =>
    runDriver(impl, "withLock", { root, file: rel, lockOptions: quick, ...extra }).result;

  describe("lock file", () => {
    it("is <record>.lock, created with {pid, acquiredAt, owner} and a trailing newline", async () => {
      const { rel, lock } = fresh();
      const ready = path.join(root, `${rel}.ready`);
      const gate = path.join(root, `${rel}.gate`);
      const before = Date.now();
      const run = runDriver(impl, "withLock", { root, file: rel, readyFile: ready, gateFile: gate });
      await waitForFile(ready);
      const raw = await readFile(lock, "utf8");
      expect(raw).toMatch(/^\{"pid":\d+,"acquiredAt":\d+,"owner":"[^"]+"\}\n$/);
      const parsed = JSON.parse(raw) as { pid: number; acquiredAt: number; owner: string };
      expect(parsed.pid).toBe(run.child.pid);
      expect(parsed.acquiredAt).toBeGreaterThanOrEqual(before);
      expect(parsed.acquiredAt).toBeLessThanOrEqual(Date.now());
      expect(parsed.owner.length).toBeGreaterThan(0);
      await writeFile(gate, "go");
      expect((await run.result).ok).toBe(true);
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("times out on a live, fresh holder and leaves its lock alone", async () => {
      const { rel, lock } = fresh();
      const planted = meta(process.pid, Date.now());
      await plantLock(lock, planted);
      const answer = await lockOnce(rel);
      expect(answer.ok).toBe(false);
      expect(answer.code).toBe("LOCK_TIMEOUT");
      expect(await readFile(lock, "utf8")).toBe(planted);
    });

    it("steals a lock older than 30 s even when its pid is alive (age rule is the real bound)", async () => {
      const { rel, lock } = fresh();
      await plantLock(lock, meta(process.pid, Date.now() - 31_000));
      expect((await lockOnce(rel)).ok).toBe(true);
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("does not steal a lock just under 30 s old while its pid is alive", async () => {
      const { rel, lock } = fresh();
      await plantLock(lock, meta(process.pid, Date.now() - 20_000));
      expect((await lockOnce(rel)).ok).toBe(false);
    });

    it("steals a fresh lock whose pid is dead (liveness only shortens the wait)", async () => {
      const { rel, lock } = fresh();
      await plantLock(lock, meta(await deadPid(), Date.now()));
      expect((await lockOnce(rel)).ok).toBe(true);
    });

    it.each([
      ["empty", ""],
      ["not JSON", "{oops"],
      ["JSON without pid and acquiredAt", "{\"owner\":\"x\"}\n"],
      ["wrong field types", "{\"pid\":\"1\",\"acquiredAt\":\"now\"}\n"]
    ])("empty-lock window: a fresh %s lock file is not stolen", async (_name, content) => {
      const { rel, lock } = fresh();
      await plantLock(lock, content);
      const answer = await lockOnce(rel);
      expect(answer.ok).toBe(false);
      expect(await readFile(lock, "utf8")).toBe(content);
    });

    it.each([
      ["empty", ""],
      ["not JSON", "{oops"]
    ])("an unreadable %s lock file older than 30 s (by mtime) is stolen", async (_name, content) => {
      const { rel, lock } = fresh();
      await plantLock(lock, content, 31_000);
      expect((await lockOnce(rel)).ok).toBe(true);
    });

    it("release removes only a lock this holder owns", async () => {
      const { rel, lock } = fresh();
      const ready = path.join(root, `${rel}.ready`);
      const gate = path.join(root, `${rel}.gate`);
      const run = runDriver(impl, "withLock", { root, file: rel, readyFile: ready, gateFile: gate });
      await waitForFile(ready);
      const foreign = meta(process.pid, Date.now());
      await writeFile(lock, foreign);
      await writeFile(gate, "go");
      expect((await run.result).ok).toBe(true);
      expect(await readFile(lock, "utf8")).toBe(foreign);
    });

    it("is not reentrant: asking again for a held lock times out", async () => {
      const { rel, lock } = fresh();
      const answer = await runDriver(impl, "nestedLock", { root, file: rel, lockOptions: quick }).result;
      expect(answer.code).toBe("LOCK_TIMEOUT");
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" }); // the outer holder still released
    });

    it("retries at once after removing a stale lock, without sleeping", async () => {
      const { rel, lock } = fresh();
      await plantLock(lock, meta(await deadPid(), Date.now()));
      const started = Date.now();
      // Two attempts and a 30 s sleep: only a retry with no sleep after the removal can succeed.
      const answer = await lockOnce(rel, { lockOptions: { maxAttempts: 2, retryDelayMs: 30_000 } });
      expect(answer.ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    it("readJsonFileLocked holds the lock while it reads", async () => {
      const { rel, abs, lock } = fresh();
      await writeFile(abs, '{\n  "n": 7\n}\n');
      const ready = path.join(root, `${rel}.ready`);
      const gate = path.join(root, `${rel}.gate`);
      const run = runDriver(impl, "readLocked", { root, file: rel, gateFile: gate, readyFile: ready });
      await waitForFile(ready);
      expect(JSON.parse(await readFile(lock, "utf8")).pid).toBe(run.child.pid);
      expect(await lockOnce(rel)).toMatchObject({ ok: false, code: "LOCK_TIMEOUT" }); // a writer waits behind the reader
      await writeFile(gate, "go");
      const answer = await run.result;
      expect(answer).toMatchObject({ ok: true, result: { n: 7 } });
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("rejects a record path outside the root", async () => {
      const answer = await lockOnce("../escape.json");
      expect(answer.ok).toBe(false);
      expect(answer.code).toBe("PATH_OUTSIDE_ROOT");
    });
  });

  describe("write", () => {
    const write = async (data: unknown, rel = fresh().rel): Promise<string> => {
      const answer = await runDriver(impl, "writeJson", { root, file: rel, data }).result;
      expect(answer.ok).toBe(true);
      return readFile(path.join(root, rel), "utf8");
    };

    it("writes JSON.stringify(data, null, 2) plus one newline, in insertion order", async () => {
      expect(await write({ b: 1, a: [1, 2, { c: null }], s: "x" })).toBe(
        '{\n  "b": 1,\n  "a": [\n    1,\n    2,\n    {\n      "c": null\n    }\n  ],\n  "s": "x"\n}\n'
      );
    });

    it("orders integer-like keys first, ascending, as JavaScript does", async () => {
      expect(await write(JSON.parse('{"b":1,"2":2,"1":1,"a":0}'))).toBe('{\n  "1": 1,\n  "2": 2,\n  "b": 1,\n  "a": 0\n}\n');
    });

    it("prints large and small numbers the way JavaScript does", async () => {
      expect(await write(JSON.parse('{"big":1e21,"mid":1e20,"small":1e-7,"neg0":-0,"f":0.1,"e":1E3}'))).toBe(
        '{\n  "big": 1e+21,\n  "mid": 100000000000000000000,\n  "small": 1e-7,\n  "neg0": 0,\n  "f": 0.1,\n  "e": 1000\n}\n'
      );
    });

    it("keeps non-BMP text and U+2028 raw, escapes control characters and lone surrogates", async () => {
      const out = await write(JSON.parse('{"emoji":"😀𝄞","ls":"\\u2028","ctl":"\\u0001\\n\\"","lone":"\\ud83d"}'));
      expect(out).toBe('{\n  "emoji": "😀𝄞",\n  "ls": "\u2028",\n  "ctl": "\\u0001\\n\\"",\n  "lone": "\\ud83d"\n}\n');
      expect(Buffer.from(out).subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    });

    it("writes empty containers as {} and [] and replaces an existing file whole", async () => {
      const { rel } = fresh();
      expect(await write({ big: "x".repeat(5000) }, rel)).toContain("xxxx");
      expect(await write({ e: {}, a: [] }, rel)).toBe('{\n  "e": {},\n  "a": []\n}\n');
    });

    it("creates missing parent directories and leaves no temp or lock file behind", async () => {
      const rel = `data/state/deep-${seq++}/a/b/record.json`;
      await write({ ok: true }, rel);
      expect(await readdir(path.dirname(path.join(root, rel)))).toEqual(["record.json"]);
    });
  });

  describe("update", () => {
    const update = (rel: string, extra: Record<string, unknown> = {}) =>
      runDriver(impl, "update", { root, file: rel, key: "n", ...extra }).result;

    it("starts from the fallback when the record is missing", async () => {
      const { rel, abs } = fresh();
      expect((await update(rel, { fallback: { n: 10 } })).ok).toBe(true);
      expect(await readFile(abs, "utf8")).toBe('{\n  "n": 11\n}\n');
    });

    it.each([
      ["truncated", '{"n": 5, "keep": tr'],
      ["empty", ""],
      ["hand-edited", "n = 5"]
    ])("keeps a %s record aside as .corrupt-<time> and continues with the fallback", async (_name, broken) => {
      const { rel, abs } = fresh();
      await writeFile(abs, broken);
      expect((await update(rel, { fallback: { fresh: true } })).ok).toBe(true);
      expect(await readFile(abs, "utf8")).toBe('{\n  "fresh": true,\n  "n": 1\n}\n');
      const asides = (await readdir(path.dirname(abs))).filter((name) => name.startsWith(`${path.basename(abs)}.corrupt-`));
      expect(asides).toHaveLength(1);
      expect(await readFile(path.join(path.dirname(abs), asides[0] as string), "utf8")).toBe(broken);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "an unreadable (EACCES) record fails the update and is not moved or changed",
      async () => {
        const { rel, abs } = fresh();
        await writeFile(abs, '{\n  "n": 5\n}\n');
        await chmod(abs, 0o000);
        try {
          expect((await update(rel)).ok).toBe(false);
        } finally {
          await chmod(abs, 0o600);
        }
        expect(await readFile(abs, "utf8")).toBe('{\n  "n": 5\n}\n');
        expect((await readdir(path.dirname(abs))).filter((name) => name.includes(".corrupt-"))).not.toContain(path.basename(abs));
      }
    );

    it("readJsonFileLocked leaves a corrupt record where it is", async () => {
      const { rel, abs } = fresh();
      await writeFile(abs, "n = 5");
      expect((await runDriver(impl, "readLocked", { root, file: rel, fallback: { x: 1 } }).result).ok).toBe(true);
      expect(await readFile(abs, "utf8")).toBe("n = 5");
    });

    it("a reclaim guard held by another waiter stops a stale lock from being removed", async () => {
      const { rel, lock } = fresh();
      await mkdir(path.dirname(lock), { recursive: true });
      await writeFile(lock, `${JSON.stringify({ pid: await deadPid(), acquiredAt: Date.now(), owner: "dead" })}\n`);
      await writeFile(`${lock}.reclaim`, "1\n");
      expect((await lockOnce(rel)).ok).toBe(false);
      expect(await readFile(lock, "utf8")).toContain('"owner":"dead"');
    });

    it("an updater that throws writes nothing and frees the lock", async () => {
      const { rel, abs, lock } = fresh();
      await writeFile(abs, '{\n  "n": 5\n}\n');
      const answer = await update(rel, { failUpdater: true });
      expect(answer).toMatchObject({ ok: false, code: "INJECTED_FAILURE" });
      expect(await readFile(abs, "utf8")).toBe('{\n  "n": 5\n}\n');
      expect((await readdir(path.dirname(abs))).filter((name) => name.startsWith(path.basename(rel)))).toEqual([path.basename(rel)]);
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("an afterCommit that throws leaves the record written, surfaces the error and frees the lock", async () => {
      const { rel, abs, lock } = fresh();
      await writeFile(abs, '{\n  "n": 5\n}\n');
      const answer = await update(rel, { failHook: true });
      expect(answer).toMatchObject({ ok: false, code: "INJECTED_FAILURE" });
      expect(await readFile(abs, "utf8")).toBe('{\n  "n": 6\n}\n');
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("runs afterCommit after the rename and before the lock is released", async () => {
      const { rel, lock } = fresh();
      const log = path.join(root, `${rel}.hook`);
      expect((await update(rel, { afterCommitLog: log })).ok).toBe(true);
      const [line] = (await readLines(log)).map((l) => JSON.parse(l) as { committed: unknown; onDisk: unknown; lockHeld: boolean });
      expect(line).toEqual({ committed: { n: 1 }, onDisk: { n: 1 }, lockHeld: true });
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
