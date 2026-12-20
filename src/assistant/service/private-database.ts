import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "../../core/infra/fs.ts";
import { withTransaction, type Transaction } from "../../core/storage/transactions.ts";

export function privateEntry(info: Stats, directory = false) {
  if (info.uid !== process.getuid?.() || (info.mode & 0o077) ||
      !(directory ? info.isDirectory() && (info.mode & 0o700) === 0o700 : info.isFile() && info.nlink === 1)) {
    throw Error("Unsafe sample history location");
  }
}

async function checkFile(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info) privateEntry(info);
  return info;
}

async function directory(root: string, stateRoot?: string) {
  if (!isAbsolute(root)) throw Error("Expected absolute sample history location");
  const repo = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../../" : "../", import.meta.url));
  const excluded = stateRoot ? [repo, resolve(stateRoot), await realpath(stateRoot)] : [repo];
  const path = resolve(root);
  function outside(location: string) {
    for (const base of excluded) {
      const diff = relative(base, location);
      if (!isAbsolute(diff) && diff !== ".." && !diff.startsWith(".." + sep)) {
        throw Error("History belongs outside the checkout and Mission Control state.");
      }
    }
  }
  outside(path);
  await mkdir(path, { recursive: true, mode: 0o700 });
  privateEntry(await lstat(path), true);
  const canonical = await realpath(path);
  outside(canonical);
  return canonical;
}

async function loadKey(path: string, create: boolean) {
  if (create) {
    const key = randomBytes(32);
    try {
      await writeFile(path, key, { flag: "wx", mode: 0o600, flush: true });
      return key;
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    privateEntry(info);
    if (info.size !== 32) throw Error("Invalid sample key");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function privateDatabase(root: string, stateRoot: string | undefined, name: "history" | "personal" | "settings",
  migrations: ((tx: Transaction) => Promise<void>)[]) {
  const folder = await directory(root, stateRoot);
  const path = join(folder, name + ".db");
  const keyPath = join(folder, name + ".key");
  const pendingPath = keyPath + ".pending";
  async function initialize() {
    if (await checkFile(keyPath)) return;
    const pending = await checkFile(pendingPath);
    const database = await checkFile(path);
    const journal = await checkFile(path + "-journal");
    if ((!pending && database) || (!database && journal)) throw Error("Incomplete sample history");
    // Only the pending key can initialize a database. Publish it before any caller can write user data.
    const key = await loadKey(pendingPath, !pending);
    try {
      await withTransaction({ path, key, create: !database, migrations }, async () => {});
      privateEntry(await lstat(path));
      await rename(pendingPath, keyPath);
    } finally {
      key.fill(0);
    }
  }

  if (!await checkFile(keyPath)) await withFileLock(folder, keyPath, initialize);
  if (!await checkFile(path) || await checkFile(pendingPath)) throw Error("Incomplete sample history");
  await checkFile(path + "-journal");
  const key = await loadKey(keyPath, false);
  const store = { path, key, create: false, migrations };
  async function check() {
    privateEntry(await lstat(folder), true);
    privateEntry(await lstat(path));
    await checkFile(path + "-journal");
    const currentKey = await loadKey(keyPath, false);
    const matches = key.equals(currentKey);
    currentKey.fill(0);
    if (!matches) throw Error("Sample history key unavailable");
  }
  return { store, folder, check };
}
