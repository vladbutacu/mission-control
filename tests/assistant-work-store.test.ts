import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { openWorkStore } from "../src/assistant/work-store.ts";
import { approveMove, beginWake, failWake, finishWake, createWork, updateWork } from "../src/assistant/work.ts";

let root: string;
let directory: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "assistant-store-"));
  await ensureHarnessRepository(root);
  directory = join(root, "item");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("rejects a stale writer and recovers the winning evidence on restart", () => {
  const first = openWorkStore(directory);
  const second = openWorkStore(directory);
  const stale = updateWork(second.load(), { version: 0, triggerId: "other", evidence: ["r2"] });
  const winner = updateWork(first.load(), { version: 0, triggerId: "source", evidence: ["r1"] });
  expect(first.commit(0, winner)).toEqual(winner);
  expect(() => second.commit(0, stale)).toThrow(/stale/);
  expect(openWorkStore(directory).load()).toEqual(winner);
});

it("commits an approved effect once across owners and ignores abandoned temporary writes", async () => {
  const store = openWorkStore(directory, createWork({ id: "local", version: 3, start: 5 }));
  const proposed = store.commit(0, updateWork(store.load(), {
    version: 0, triggerId: "../../input", evidence: ["r1"], suggestion: "Move the block",
    move: { target: "local", start: 12, calendarVersion: 3 },
  }));
  const other = openWorkStore(directory);
  const grant = { approved: true, receipt: proposed.pending! };
  const duplicate = approveMove(other.load(), grant, 2);
  store.commit(1, approveMove(proposed, grant, 2));
  expect(() => other.commit(1, duplicate)).toThrow(/stale/);
  const files = await readdir(directory);
  expect(files.sort()).toEqual(["initial.json", "work-1.json", "work-2.json"]);
  for (const file of files) expect((await stat(join(directory, file))).mode & 0o777).toBe(0o600);
  await writeFile(join(directory, ".unfinished.tmp"), "{");
  const restored = openWorkStore(directory).load();
  expect(restored.calendar).toEqual({ id: "local", version: 4, start: 12 });
  expect(() => approveMove(restored, grant, 2)).toThrow();
});

it("fails closed on a malformed published version instead of accepting a replay", async () => {
  const store = openWorkStore(directory);
  expect(() => store.commit(0, { ...store.load(), version: 2 })).toThrow();
  await writeFile(join(directory, "work-1.json"), JSON.stringify(store.load()));
  expect(() => store.load()).toThrow(/version/);
});

it("claims once before dispatch and recovers interrupted work without retrying", () => {
  const first = openWorkStore(directory);
  const second = openWorkStore(directory);
  const competing = beginWake(second.load(), "different");
  const claimed = first.commit(0, beginWake(first.load(), "changed"));
  expect(() => second.commit(0, competing)).toThrow(/stale/);
  expect(() => beginWake(second.load(), "different")).toThrow();
  const recovered = openWorkStore(directory);
  expect(recovered.load()).toEqual(claimed);
  recovered.commit(1, failWake(recovered.load()));
  expect(first.load().incomplete).toBe(true);
  expect(() => beginWake(first.load(), "changed")).toThrow(/duplicate/);
  const next = second.commit(2, beginWake(second.load(), "different"));
  second.commit(3, finishWake(next, { triggerId: "different", version: 3, evidence: ["r3"] }));
  expect(first.load().incomplete).toBeUndefined();
});
