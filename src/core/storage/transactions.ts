import { randomUUID } from "node:crypto";
import { link, lstat, open, unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Database } from "@journeyapps/sqlcipher";

type Value = string | number | Buffer | null;

export interface Transaction {
  run(sql: string, values?: readonly Value[]): Promise<number>;
  all<T extends object = Record<string, unknown>>(sql: string, values?: readonly Value[]): Promise<T[]>;
}

interface Store {
  path: string;
  key: Buffer;
  create: boolean;
  migrations: readonly ((tx: Transaction) => Promise<void>)[];
}

const applicationId = 0x4d435458;

function statements(db: Database): Transaction {
  return {
    run(sql, values = []) {
      return new Promise<number>((resolve, reject) => {
        db.run(sql, values, function (error) {
          if (error) reject(error);
          else resolve(this.changes);
        });
      });
    },
    all<T extends object>(sql: string, values: readonly Value[] = []) {
      return new Promise<T[]>((resolve, reject) => {
        db.all(sql, values, (error, rows) => error ? reject(error) : resolve(rows));
      });
    }
  };
}

async function value(tx: Transaction, sql: string) {
  const [row] = await tx.all(sql);
  return row && Object.values(row)[0];
}

// SQLite can roll back on a failed statement before its caller sees the error.
// Never issue a queued statement after that failure, even if the caller catches it.
async function scoped<T>(connection: Transaction, work: (tx: Transaction) => Promise<T>): Promise<T> {
  let tail = Promise.resolve();
  let open = true;
  function enqueue<R>(operation: () => Promise<R>) {
    if (!open) return Promise.reject<R>(Error("Transaction closed"));
    const result = tail.then(operation);
    tail = result.then(() => undefined);
    // Keep the rejection on the chain until the scope drains it.
    void tail.catch(() => undefined);
    return result;
  }
  const tx: Transaction = {
    run: (sql, values) => enqueue(() => connection.run(sql, values)),
    all: <Row extends object>(sql: string, values?: readonly Value[]) => enqueue(() => connection.all<Row>(sql, values))
  };
  try {
    return await work(tx);
  } finally {
    open = false;
    await tail;
  }
}

async function configure(tx: Transaction, key: Buffer) {
  if (await value(tx, "PRAGMA cipher_version") !== "4.14.0 community") {
    throw Error("Unsupported encryption build");
  }
  await tx.run(`PRAGMA key = "x'${key.toString("hex")}'"`);
  if (await value(tx, "SELECT sqlite_version()") !== "3.51.3") throw Error("Unsupported SQLite build");
  await tx.all("SELECT count(*) FROM sqlite_schema");
  if (await value(tx, "PRAGMA cipher_status") !== "1") throw Error("Encryption unavailable");
  await tx.run("PRAGMA temp_store = MEMORY");
  await tx.run("PRAGMA synchronous = FULL");
  await tx.run("PRAGMA foreign_keys = ON");
  await tx.run("PRAGMA trusted_schema = OFF");
  if (await value(tx, "PRAGMA temp_store") !== 2 || await value(tx, "PRAGMA synchronous") !== 2 ||
      await value(tx, "PRAGMA journal_mode") !== "delete" || await value(tx, "PRAGMA foreign_keys") !== 1) {
    throw Error("Unsafe transaction settings");
  }
}

// SQLite marks itself ready before SQLCipher's extra initialization finishes.
// Wait for the first native open callback, even across different store paths.
let firstOpen: Promise<void> | undefined;

async function openDatabase(path: string, readOnly = false) {
  const { default: sql } = await import("@journeyapps/sqlcipher");
  if (firstOpen) await firstOpen;
  const opening = new Promise<Database>((resolve, reject) => {
    const handle = new sql.Database(path, (readOnly ? sql.OPEN_READONLY : sql.OPEN_READWRITE) | sql.OPEN_PRIVATECACHE,
      error => error ? reject(error) : resolve(handle));
  });
  firstOpen ??= opening.then(() => undefined, () => undefined);
  return opening;
}

async function connected<T>(path: string, key: Buffer, work: (tx: Transaction) => Promise<T>, readOnly = false) {
  const db = await openDatabase(path, readOnly);
  try {
    db.configure("busyTimeout", 1500);
    const tx = statements(db);
    await configure(tx, key);
    return await work(tx);
  } finally {
    await new Promise<void>((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
}

// Publish only a closed, keyed file. Concurrent creators must use the winner's database.
async function initialize({ path, key }: Store) {
  const stage = path + "." + randomUUID();
  await (await open(stage, "wx", 0o600)).close();
  try {
    await connected(stage, key, tx => tx.run(`PRAGMA application_id = ${applicationId}`));
    await link(stage, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await unlink(stage);
  }
}

async function verifyFile(store: Store) {
  const existing = await lstat(store.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" || !store.create) throw error;
  });
  if (!existing) await initialize(store);
  const info = existing ?? await lstat(store.path);
  if (!info.isFile() || !info.size || (info.mode & 0o077)) throw Error("Invalid or unprotected transaction store");
}

/** Only trusted domain code supplies SQL. Bind all records as values. */
export async function withTransaction<T>(store: Store, work: (tx: Transaction) => Promise<T>): Promise<T> {
  if (!Buffer.isBuffer(store.key) || store.key.length !== 32) throw Error("Transaction store locked");
  if (!isAbsolute(store.path) || !store.migrations.length) throw Error("Invalid store configuration");
  await verifyFile(store);
  return connected(store.path, store.key, async tx => {
    await tx.run("BEGIN IMMEDIATE");
    try {
      const version = await value(tx, "PRAGMA user_version");
      if (await value(tx, "PRAGMA application_id") !== applicationId ||
          typeof version !== "number" || version < 0 || version > store.migrations.length) {
        throw Error("Unsupported transaction schema");
      }
      for (const migrate of store.migrations.slice(version)) await scoped(tx, migrate);
      if (version < store.migrations.length) await tx.run(`PRAGMA user_version = ${store.migrations.length}`);
      const result = await scoped(tx, work);
      await tx.run("COMMIT");
      return result;
    } catch (error) {
      // SQLite can already have rolled back after an I/O failure.
      await tx.run("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

export async function withReadOnlyTransaction<T>(store: Store, work: (tx: Transaction) => Promise<T>): Promise<T> {
  if (!Buffer.isBuffer(store.key) || store.key.length !== 32) throw Error("Transaction store locked");
  if (!isAbsolute(store.path) || !store.migrations.length || store.create) throw Error("Invalid store configuration");
  await verifyFile(store);
  return connected(store.path, store.key, async tx => {
    await tx.run("BEGIN");
    try {
      const version = await value(tx, "PRAGMA user_version");
      if (await value(tx, "PRAGMA application_id") !== applicationId || version !== store.migrations.length) {
        throw Error("Unsupported transaction schema");
      }
      const result = await scoped(tx, work);
      await tx.run("COMMIT");
      return result;
    } catch (error) {
      await tx.run("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }, true);
}
