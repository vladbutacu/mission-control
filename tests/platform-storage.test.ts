import fs from "node:fs/promises";
import sql from "@journeyapps/sqlcipher";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withReadOnlyTransaction, withTransaction, type Transaction } from "../src/core/storage/transactions.ts";

let root: string;
const marker = "SYNTHETIC_9f8f6dd6_704a_4d2c_bf1d_e935dd8418a9";

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "mc-store-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function store() {
  const migrate = async (tx: Transaction) => {
    await tx.run("CREATE TABLE claims (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  };
  return { path: join(root, "store.db"), key: randomBytes(32), create: true, migrations: [migrate] };
}

it("reads a current encrypted store without writes and refuses a schema needing migration", async () => {
  const options = store();
  await withTransaction(options, tx => tx.run("INSERT INTO claims VALUES (1, ?)", [marker]));
  const before = await readFile(options.path);
  const readOnly = { ...options, create: false };
  expect(await withReadOnlyTransaction(readOnly, tx => tx.all("SELECT payload FROM claims")))
    .toEqual([{ payload: marker }]);
  await expect(withReadOnlyTransaction(readOnly, tx => tx.run("DELETE FROM claims"))).rejects.toThrow();
  await expect(withReadOnlyTransaction({ ...readOnly, migrations: [...options.migrations, async () => {}] },
    async () => undefined)).rejects.toThrow("Unsupported transaction schema");
  expect(await readFile(options.path)).toEqual(before);
  expect(await readdir(root)).toEqual(["store.db"]);
});

async function inspectArtifacts() {
  const files = await readdir(root);
  expect(files).toContain("store.db");
  for (const file of files) {
    const data = await readFile(join(root, file));
    if (data.includes("SQLite format 3\0") || data.includes(marker) || data.includes(Buffer.from(marker, "utf16le"))) {
      throw Error("Plaintext detected in " + file);
    }
  }
  return files;
}

it("waits for the first native open before starting independent SQLCipher connections", async () => {
  const options = store();
  await withTransaction(options, async () => {});
  vi.resetModules();
  const { withTransaction: coldTransaction } = await import("../src/core/storage/transactions.ts");
  // Let both callers reach the driver without depending on filesystem scheduling.
  const info = await fs.lstat(options.path);
  vi.spyOn(fs, "lstat").mockResolvedValueOnce(info).mockResolvedValueOnce(info);
  let hold!: (release: () => void) => void;
  const opened = new Promise<() => void>(resolve => { hold = resolve; });
  const { Database } = sql;
  const opens = vi.spyOn(sql, "Database").mockImplementationOnce(class extends Database {
    constructor(path: string, mode?: number, done?: (error: Error | null) => void) {
      super(path, mode, error => hold(() => done?.(error)));
    }
  });
  const writes = [1, 2].map(id => coldTransaction(options,
    tx => tx.run("INSERT INTO claims VALUES (?, 'committed')", [id])));
  const release = await opened;
  await vi.dynamicImportSettled();
  const pending = opens.mock.calls.length;
  release();
  expect(await Promise.all(writes)).toEqual([1, 1]);
  expect(pending).toBe(1);
  expect(opens).toHaveBeenCalledTimes(2);
  expect(await withTransaction(options, tx => tx.all("SELECT id FROM claims ORDER BY id"))).toEqual([{ id: 1 }, { id: 2 }]);
});

it("encrypts committed rows and the live rollback journal, with memory-only temporary tables", async () => {
  const options = store();
  await withTransaction(options, async tx => {
    await tx.run("INSERT INTO claims VALUES (1, ?)", [marker]);
  });
  await inspectArtifacts();
  expect((await stat(options.path)).mode & 0o077).toBe(0);
  await withTransaction({ ...options, create: false }, async tx => {
    expect(await tx.all("SELECT payload FROM claims")).toEqual([{ payload: marker }]);
    expect(await tx.all("PRAGMA cipher_status")).toEqual([{ cipher_status: "1" }]);
    expect(await tx.all("PRAGMA cipher_integrity_check")).toEqual([]);
    expect(await tx.all("PRAGMA temp_store")).toEqual([{ temp_store: 2 }]);
    await tx.run("UPDATE claims SET payload = 'replacement'");
    await tx.run("CREATE TEMP TABLE scratch AS SELECT ? AS secret, zeroblob(8388608) AS padding", [marker]);
    expect(await tx.all("SELECT secret FROM scratch")).toEqual([{ secret: marker }]);
    expect(await inspectArtifacts()).toContain("store.db-journal");
  });
  expect(await inspectArtifacts()).toEqual(["store.db"]);
});

it("refuses a missing store, missing key, wrong key and unkeyed files without replacing them", async () => {
  const options = store();
  const work = async () => { throw Error("entered callback"); };
  await expect(withTransaction({ ...options, create: false }, work)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(withTransaction({ ...options, key: Buffer.alloc(0) }, work)).rejects.toThrow("locked");
  expect(await readdir(root)).toEqual([]);
  await withTransaction(options, tx => tx.run("INSERT INTO claims VALUES (1, ?)", [marker]));
  const before = await readFile(options.path);
  await expect(withTransaction({ ...options, key: randomBytes(32) }, work)).rejects.toMatchObject({ code: "SQLITE_NOTADB" });
  expect(await readFile(options.path)).toEqual(before);
  const alias = join(root, "alias.db");
  await symlink(options.path, alias);
  await expect(withTransaction({ ...options, path: alias }, work)).rejects.toThrow("unprotected");
  const path = join(root, "empty.db");
  await writeFile(path, "", { mode: 0o600 });
  await expect(withTransaction({ ...options, path }, work)).rejects.toThrow("unprotected");
  expect((await stat(path)).size).toBe(0);
});

it("rejects a usable plaintext database and detects an independent temporary spill", async () => {
  const options = store();
  await writeFile(options.path, "", { mode: 0o600 });
  const unencrypted = new DatabaseSync(options.path);
  try {
    unencrypted.exec("CREATE TABLE claims (payload TEXT)");
    unencrypted.prepare("INSERT INTO claims VALUES (?)").run(marker);
  } finally {
    unencrypted.close();
  }
  const bytes = await readFile(options.path);
  expect(bytes.includes(marker)).toBe(true);
  await expect(withTransaction(options, tx => tx.all("SELECT * FROM claims"))).rejects.toMatchObject({ code: "SQLITE_NOTADB" });
  expect(await readFile(options.path)).toEqual(bytes);
  await rm(options.path);
  await withTransaction(options, tx => tx.run("INSERT INTO claims VALUES (1, ?)", [marker]));
  await writeFile(join(root, "store.db-journal"), Buffer.from(marker, "utf16le"));
  await expect(inspectArtifacts()).rejects.toThrow("Plaintext detected in store.db-journal");
});

it("rolls back data and schema together and fences an older binary after upgrade", async () => {
  const original = store();
  const read = (tx: Transaction) => tx.all("SELECT * FROM claims");
  await withTransaction(original, tx => tx.run("INSERT INTO claims VALUES (1, ?)", [marker]));
  const upgrade = async (tx: Transaction) => {
    await tx.run("ALTER TABLE claims ADD COLUMN generation INTEGER DEFAULT 2");
    await tx.run("UPDATE claims SET payload='new'");
  };
  const newer = { ...original, create: false, migrations: [...original.migrations, upgrade] };
  await expect(withTransaction(newer, async () => { throw Error("interrupted"); })).rejects.toThrow("interrupted");
  expect(await withTransaction(original, read)).toEqual([{ id: 1, payload: marker }]);
  expect(await withTransaction(newer, read)).toEqual([{ id: 1, payload: "new", generation: 2 }]);
  await expect(withTransaction(original, read)).rejects.toThrow("Unsupported transaction schema");
  expect(await withTransaction(newer, read)).toEqual([{ id: 1, payload: "new", generation: 2 }]);
});

it("reports a real SQLITE_FULL and preserves the previous committed state on two reopens", async () => {
  const options = store();
  await withTransaction(options, tx => tx.run("INSERT INTO claims VALUES (1, ?)", [marker]));
  await expect(withTransaction(options, async tx => {
    await tx.run("PRAGMA max_page_count=4");
    await tx.run("DELETE FROM claims");
    await tx.run("INSERT INTO claims VALUES (2, zeroblob(1048576))");
  })).rejects.toMatchObject({ code: "SQLITE_FULL" });
  for (let i = 0; i < 2; i++) {
    expect(await withTransaction({ ...options, create: false }, tx => tx.all("SELECT * FROM claims")))
      .toEqual([{ id: 1, payload: marker }]);
  }
});

it("lets two concurrent creators compete for a unique claim without replacing the winning file", async () => {
  const options = store();
  const compete = (worker: string) => withTransaction(options,
    tx => tx.run("INSERT OR IGNORE INTO claims VALUES (1, ?)", [worker]));
  expect((await Promise.all([compete("first"), compete("second")])).sort()).toEqual([0, 1]);
  expect(await withTransaction({ ...options, create: false }, tx => tx.all("SELECT id FROM claims"))).toEqual([{ id: 1 }]);
});

it.each(["caught", "queued"])("fences %s statements when SQLite rolls back without notifying the callback", async mode => {
  const options = store();
  await withTransaction(options, tx => tx.run("INSERT INTO claims VALUES (1, ?)", [marker]));
  const attempt = withTransaction(options, async tx => {
    await tx.run("PRAGMA max_page_count=4");
    const full = tx.run("INSERT INTO claims VALUES (2, zeroblob(1048576))");
    if (mode === "caught") await full.catch(() => undefined);
    await Promise.allSettled([full, tx.run("INSERT INTO claims VALUES (3, 'late')")]);
  });
  const result = await attempt.then(() => "committed", (error: NodeJS.ErrnoException) => error.code);
  const rows = await withTransaction({ ...options, create: false }, tx => tx.all("SELECT id FROM claims"));
  expect({ rows, result }).toEqual({ rows: [{ id: 1 }], result: "SQLITE_FULL" });
});
