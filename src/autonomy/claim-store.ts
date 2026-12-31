import { randomBytes } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeRootPath } from "../core/infra/fs.ts";
import { claimSchema } from "../core/storage/claims.ts";
import { withReadOnlyTransaction, withTransaction, type Transaction } from "../core/storage/transactions.ts";

const migrations = [claimSchema];

// Keep operational claims outside restorable job metadata. Only this ledger's
// local key and content-free identifiers belong here, never private records.
async function initialize(dir: string) {
  const stage = await mkdtemp(dir + ".");
  try {
    const key = randomBytes(32);
    await writeFile(join(stage, "key"), key, { flag: "wx", mode: 0o600 });
    await withTransaction({ path: join(stage, "ledger"), key, migrations, create: true }, async () => {});
    await rename(stage, dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function withJobClaims<T>(root: string, work: (tx: Transaction) => Promise<T>) {
  const dir = safeRootPath(root, "data/autonomy-claims");
  await lstat(dir).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    await initialize(dir);
  });
  return openClaims(dir, work, false);
}

export async function readJobClaims<T>(root: string, work: (tx: Transaction) => Promise<T>): Promise<T | undefined> {
  const dir = safeRootPath(root, "data/autonomy-claims");
  try {
    await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const parent = await lstat(safeRootPath(root, "data"));
      if (!parent.isDirectory()) throw Error("Invalid maintenance ledger parent");
      return undefined;
    }
    throw error;
  }
  return openClaims(dir, work, true);
}

async function openClaims<T>(dir: string, work: (tx: Transaction) => Promise<T>, readOnly: boolean) {
  const stat = await lstat(dir);
  const keyFile = join(dir, "key");
  const file = await lstat(keyFile);
  if (!stat.isDirectory() || !file.isFile() || file.size !== 32 || (file.mode & 0o077)) {
    throw Error("Invalid maintenance ledger");
  }
  return (readOnly ? withReadOnlyTransaction : withTransaction)({
    path: join(dir, "ledger"), key: await readFile(keyFile), migrations, create: false
  }, work);
}
