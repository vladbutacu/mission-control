import { saveProjectNote } from "../src/memory/project-operations.ts";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { randomBytes } from "node:crypto";
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withProjectNotes, type ProjectStore } from "../src/memory/project-store.ts";

let root: string;
let config: ProjectStore;
const scope = { domain: "project", store: "alpha", project: "canary-project", generation: 1 } as const;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-notes-"));
  config = { path: join(root, "notes.db"), key: randomBytes(32), create: true, scope, deletionGeneration: 3 };
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("binds even an empty store before entering the callback", async () => {
  await withProjectNotes(config, () => undefined);
  const work = vi.fn();
  await expect(withProjectNotes({ ...config, scope: { ...scope, project: "other" } }, work)).rejects.toThrow();
  expect(work).not.toHaveBeenCalled();
});

const assertion = { title: "Canary", body: " authored-canary\r\n", type: "decision", tags: ["topic"],
  aliases: ["slug"], provenance: "source:1" };
const event = { requestId: "one", expectedRevision: 0, scope, subject: "id", from: 0, until: null, assertion };

it("commits notes and receipts together and preserves exact historical reads", async () => {
  await withProjectNotes(config, notes => {
    expect(notes.revise(event, 1)).toBe(1);
    notes.setMetadata("ledger", "receipt-canary");
  });
  const reopen = { ...config, create: false };
  const edit = { ...event, requestId: "two", expectedRevision: 1,
    assertion: { ...assertion, body: "changed", aliases: ["slug", "new"] } };
  await expect(withProjectNotes(reopen, notes => {
    notes.revise(edit, 2);
    notes.setMetadata("ledger", "aborted");
    throw Error("abort");
  })).rejects.toThrow("abort");
  await withProjectNotes(reopen, notes => {
    expect(notes.revision).toBe(1);
    expect(notes.getMetadata("ledger")).toBe("receipt-canary");
    expect(notes.revise(edit, 2)).toBe(2);
  });
  await withProjectNotes(reopen, notes => {
    expect(notes.revise(event, 3)).toBe(1);
    expect(notes.revision).toBe(2);
    expect(notes.read("id", 3, 1)?.assertion).toEqual(assertion);
    expect(notes.read("slug", 3)?.assertion).toEqual(edit.assertion);
    expect(notes.search("changed", 3)).toEqual(notes.list(3));
    expect(notes.list(3)).toHaveLength(1);
    expect(() => notes.revise({ ...edit, scope: { ...scope, project: "other" } }, 3)).toThrow();
  });
  for (const value of ["SQLite format 3", "authored-canary", "receipt-canary", scope.project]) {
    expect((await readFile(config.path)).includes(value)).toBe(false);
  }
});

it("closes escaped sessions and rejects stale fences without losing receipts", async () => {
  const escaped = await withProjectNotes(config, notes => {
    notes.setMetadata("receipt", "original");
    notes.advanceDeletionGeneration(4);
    return notes;
  });
  expect(() => escaped.list(1)).toThrow();
  expect(() => escaped.getMetadata("receipt")).toThrow();
  await expect(withProjectNotes(config, notes => notes.list(1))).rejects.toThrow();
  await withProjectNotes({ ...config, deletionGeneration: 4, create: false }, notes => {
    expect(notes.getMetadata("receipt")).toBe("original");
    expect(() => notes.advanceDeletionGeneration(3)).toThrow();
  });
});

it.each(["before", "after"])("restarts after interruption %s publishing a bound project", async phase => {
  const worker = fileURLToPath(new URL("./helpers/project-store-worker.ts", import.meta.url));
  const child = spawnSync(process.execPath, [worker, config.path, phase],
    { timeout: 10000, encoding: "utf8" });
  expect(child.status, child.stderr).toBe(phase === "before" ? 71 : 72);
  const reopen = { ...config, key: Buffer.alloc(32, 7), create: false };
  const stage = (await readdir(root)).find(name => name.startsWith("notes.db.stage-"))!;
  const independent = await mkdtemp(config.path + ".stage-");
  const source = join(independent, "project.db");
  await copyFile(import.meta.filename, source);
  if (phase === "before") {
    await expect(withProjectNotes(reopen, notes => notes.list(1))).rejects.toMatchObject({ code: "ENOENT" });
    await withProjectNotes({ ...reopen, create: true }, notes => notes.revise(event, 1));
  } else {
    const other = { ...reopen, create: true, scope: { ...scope, store: "other" } };
    await expect(withProjectNotes(other, notes => notes.list(1))).rejects.toThrow();
    expect((await lstat(config.path)).nlink).toBe(2);
  }
  expect(await withProjectNotes(reopen, notes => notes.revision)).toBe(phase === "before" ? 1 : 0);
  expect((await lstat(config.path)).nlink).toBe(1);
  expect(await readFile(source)).toEqual(await readFile(import.meta.filename));
  if (phase === "after") {
    expect(await readdir(root)).toHaveLength(2);
    const reused = join(root, stage);
    await mkdir(reused);
    await copyFile(source, join(reused, "project.db"));
    await link(config.path, join(root, "independent-link"));
    await withProjectNotes(reopen, notes => notes.setMetadata("receipt", "kept"));
    expect(await readFile(join(reused, "project.db"))).toEqual(await readFile(source));
    expect((await lstat(config.path)).nlink).toBe(2);
  }
});

it("rejects absent authority, moved copies and mismatched enrollment without changing bytes", async () => {
  const work = vi.fn();
  for (const override of [{ key: undefined }, { key: Buffer.alloc(31) }, { path: "relative" },
    { create: false }, { scope: { ...scope, domain: "personal" } }, { deletionGeneration: -1 }]) {
    await expect(withProjectNotes({ ...config, ...override } as ProjectStore, work)).rejects.toThrow();
  }
  expect(await readdir(root)).toEqual([]);
  await withProjectNotes(config, notes => notes.revise(event, 1));
  const before = await readFile(config.path);
  const copy = join(root, "copy.db");
  await copyFile(config.path, copy);
  for (const override of [{ key: randomBytes(32) }, { scope: { ...scope, generation: 2 } },
    { scope: { ...scope, store: "other" } }, { deletionGeneration: 4 }, { path: copy }]) {
    await expect(withProjectNotes({ ...config, ...override }, work)).rejects.toThrow();
  }
  expect(work).not.toHaveBeenCalled();
  expect(await readFile(config.path)).toEqual(before);
  expect(await readFile(copy)).toEqual(before);
});

it("never adopts an unbound transaction store or writes through a newer schema", async () => {
  const migrate = async () => undefined;
  const work = vi.fn();
  await withTransaction({ ...config, migrations: [migrate] }, tx => tx.run("PRAGMA user_version=0"));
  const before = await readFile(config.path);
  await expect(withProjectNotes(config, work)).rejects.toThrow("Uninitialized");
  expect(await readFile(config.path)).toEqual(before);
  await withTransaction({ ...config, migrations: [migrate] }, tx => tx.run("CREATE TABLE unrelated(id INTEGER)"));
  await expect(withProjectNotes(config, work)).rejects.toThrow();
  const newer = { ...config, path: join(root, "newer.db") };
  await withProjectNotes(newer, notes => notes.setMetadata("ledger", "preserved"));
  await withTransaction({ ...newer, migrations: [migrate, migrate] }, migrate);
  const snapshot = await readFile(newer.path);
  await expect(withProjectNotes(newer, work)).rejects.toThrow("Unsupported transaction schema");
  expect(work).not.toHaveBeenCalled();
  expect(await readFile(newer.path)).toEqual(snapshot);
});

it("keeps projects independent when ids and aliases overlap", async () => {
  const second = { ...config, path: join(root, "second.db"), key: randomBytes(32),
    scope: { ...scope, project: "second" } };
  await withProjectNotes(config, notes => notes.revise(event, 1));
  await withProjectNotes(second, notes => notes.revise({ ...event, scope: second.scope,
    assertion: { ...assertion, body: "independent" } }, 1));
  await withProjectNotes(config, notes => {
    expect(notes.search("independent", 2)).toEqual([]);
    expect(notes.read("slug", 2)?.assertion).toEqual(assertion);
  });
  await withProjectNotes(second, notes => {
    expect(notes.search("authored", 2)).toEqual([]);
    expect(notes.read("slug", 2)?.assertion.body).toBe("independent");
  });
});

it("allows only one enrollment to win concurrent publication", async () => {
  const alternate = { ...config, scope: { ...scope, project: "other" } };
  const outcomes = await Promise.allSettled([config, alternate].map(store =>
    withProjectNotes(store, notes => notes.setMetadata("winner", store.scope.project))));
  expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const winner = outcomes[0]?.status === "fulfilled" ? config : alternate;
  expect(await withProjectNotes({ ...winner, create: false }, notes => notes.getMetadata("winner")))
    .toBe(winner.scope.project);
  expect(await readdir(root)).toEqual(["notes.db"]);
});

it("stores appended text once and composes historical and current reads across edits", async () => {
  const first = "first-entry".repeat(100);
  await withProjectNotes(config, notes => {
    let saved;
    for (const content of [first, first + " second", first + " second third", "edited", "edited fourth"]) {
      saved = saveProjectNote(notes, scope, "project:sample", {
        title: "Overview", slug: "overview", content, rationale: "",
        ...(saved && { id: saved.id, expectedRevision: saved.revision }),
      }, 100);
    }
  });
  await withProjectNotes(config, notes => {
    expect(notes.read("overview", 100, 2)?.assertion.body).toBe(first + " second");
    expect(notes.read("overview", 100, 3)?.assertion.body).toBe(first + " second third");
    expect(notes.list(100)[0]?.assertion.body).toBe("edited fourth");
    expect(notes.search("edited", 100)[0]?.assertion.body).toBe("edited fourth");
  });
  await withTransaction({ ...config, create: false, migrations: [async () => {}] }, async tx => {
    const [row] = await tx.all<{ records: string }>("SELECT records FROM project_notes");
    expect(row!.records.split(first).length).toBe(2);
  });
});
