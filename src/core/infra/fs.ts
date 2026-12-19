import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { guardedCommit } from "./commit.ts";
import { containedPath } from "../paths/contained.ts";

interface FileLockOptions {
  maxAttempts?: number;
  retryDelayMs?: number;
  staleMs?: number;
}

const DEFAULT_FILE_LOCK_OPTIONS: Required<FileLockOptions> = {
  maxAttempts: 100,
  retryDelayMs: 25,
  staleMs: 30_000
};

/**
 * Resolve `filePath` under the containing `root`. Every helper below calls this before it touches
 * the disk, so a path that escapes its root throws instead of reading or writing elsewhere.
 */
function pathWithin(root: string, filePath: string): string {
  const resolved = containedPath(root, filePath);
  if (!resolved) {
    throw new Error(`Path must stay inside ${root}: ${filePath}`);
  }
  return resolved;
}

function lockPathFor(filePath: string): string {
  return `${filePath}.lock`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

type LockMeta = { pid: number; acquiredAt: number; owner?: string };

function parseLockMeta(raw: string): LockMeta | null {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; acquiredAt?: unknown; owner?: unknown };
    if (typeof parsed.pid === "number" && typeof parsed.acquiredAt === "number") {
      return {
        pid: parsed.pid,
        acquiredAt: parsed.acquiredAt,
        ...(typeof parsed.owner === "string" ? { owner: parsed.owner } : {})
      };
    }
  } catch {
    /* corrupt lock metadata */
  }
  return null;
}

async function readLockRaw(lockPath: string): Promise<string | null> {
  try {
    return await readFile(lockPath, "utf8");
  } catch {
    return null;
  }
}

async function readLockMeta(root: string, lockPath: string): Promise<LockMeta | null> {
  const raw = await readLockRaw(pathWithin(root, lockPath));
  return raw === null ? null : parseLockMeta(raw);
}

/**
 * Remove the lock only if it still holds `judgedRaw`, the content the caller judged stale. Waiters
 * take a `<lock>.reclaim` file first (O_EXCL), so only one of them checks and removes at a time. A
 * live holder never uses it, and cannot create the lock while the stale one exists, so no new live
 * lock can appear between the check and the removal.
 * shortcut: a reclaimer killed mid-way leaves the reclaim file; it is cleared after `staleMs`.
 */
async function removeLockIfUnchanged(root: string, safeLock: string, judgedRaw: string, staleMs: number): Promise<boolean> {
  const reclaim = pathWithin(root, `${safeLock}.reclaim`);
  try {
    await writeFile(reclaim, `${process.pid}\n`, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        if (Date.now() - (await stat(reclaim)).mtimeMs > staleMs) await rm(reclaim, { force: true });
      } catch {
        /* the reclaimer finished */
      }
    }
    return false;
  }
  try {
    const current = await readLockRaw(safeLock);
    if (current === null) return true;
    if (current !== judgedRaw) return false; // replaced by someone else: not the lock we judged
    await rm(safeLock, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    await rm(reclaim, { force: true }).catch(() => undefined);
  }
}

async function tryClearStaleLock(root: string, lockPath: string, staleMs: number): Promise<boolean> {
  const safeLock = pathWithin(root, lockPath);
  const raw = await readLockRaw(safeLock);
  if (raw === null) return true; // file does not exist, nothing holds it
  const meta = parseLockMeta(raw);
  if (meta) {
    const stale = Date.now() - meta.acquiredAt > staleMs || !(await isPidAlive(meta.pid));
    return stale ? removeLockIfUnchanged(root, safeLock, raw, staleMs) : false;
  }
  // Another writer may still be filling a newly created lock. Never steal it while fresh.
  let ageMs: number;
  try {
    ageMs = Date.now() - (await stat(safeLock)).mtimeMs;
  } catch {
    return true; // file does not exist — nothing holds it
  }
  return ageMs > staleMs ? removeLockIfUnchanged(root, safeLock, raw, staleMs) : false;
}

async function tryPublishLock(root: string, safeLock: string, owner: string): Promise<boolean> {
  const staged = pathWithin(root, path.join(path.dirname(safeLock), `.lock-${randomUUID()}.tmp`));
  const meta = { pid: process.pid, acquiredAt: Date.now(), owner };
  try {
    await writeFile(staged, `${JSON.stringify(meta)}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(staged).catch(() => undefined);
    throw error;
  }
  try {
    // A crash before this exclusive link leaves no lock. After it, readers can identify the holder.
    await link(staged, safeLock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    // Once published, cleanup must not turn a successful acquisition into an abandoned lock.
    await unlink(staged).catch(() => undefined);
  }
}

async function acquireFileLock(root: string, lockPath: string, options: Required<FileLockOptions>): Promise<string> {
  const safeLock = pathWithin(root, lockPath);
  const owner = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  for (let attempt = 0; attempt < options.maxAttempts; attempt++) {
    await ensureDir(root, path.dirname(safeLock));
    if (await tryPublishLock(root, safeLock, owner)) return owner;
    if (await tryClearStaleLock(root, safeLock, options.staleMs)) continue;
    await sleep(options.retryDelayMs);
  }
  throw new Error(`Timed out acquiring lock for ${safeLock}`);
}

async function releaseFileLock(root: string, lockPath: string, owner: string): Promise<void> {
  const safeLock = pathWithin(root, lockPath);
  const meta = await readLockMeta(root, safeLock);
  if (meta?.owner !== owner) {
    return;
  }
  await rm(safeLock, { force: true });
}

export async function ensureDir(root: string, dir: string): Promise<void> {
  await mkdir(pathWithin(root, dir), { recursive: true });
}

export async function writeFileIfMissing(root: string, filePath: string, content: string): Promise<void> {
  const file = pathWithin(root, filePath);
  try {
    if (!(await stat(file)).isFile()) throw new Error(`Expected a regular file at ${file}`);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const parent = path.dirname(file);
  await ensureDir(root, parent);
  const staging = await mkdtemp(path.join(parent, ".init-"));
  try {
    const staged = path.join(staging, "content");
    await writeFile(staged, content, { flag: "wx" });
    // A hard link publishes complete bytes atomically without replacing a concurrent creator.
    try {
      await link(staged, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await stat(file)).isFile()) throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Read a record for an update, under its lock. A missing file gives the fallback. A file that is empty
 * or not valid JSON is moved to `<file>.corrupt-<time>-<pid>-<n>` and logged, so the write that follows
 * cannot destroy its bytes. Any other read error (EACCES, EIO, ...) is thrown and the file is left alone.
 * If the move fails the error is thrown too: the old bytes are never overwritten.
 * shortcut: no cap on `.corrupt-*` files; add a sweeper if a bad writer ever fills a folder.
 */
let corruptSeq = 0;

async function readJsonFileForUpdate<T>(root: string, filePath: string, fallback: T): Promise<T> {
  const file = pathWithin(root, filePath);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    const aside = pathWithin(root, `${file}.corrupt-${Date.now()}-${process.pid}-${corruptSeq++}`);
    await rename(file, aside);
    console.warn(`Record ${file} is not valid JSON (${(err as Error).message}). Moved to ${aside}; continuing with the fallback.`);
    return fallback;
  }
}

export async function readJsonFile<T>(root: string, filePath: string, fallback: T): Promise<T> {
  const file = pathWithin(root, filePath);
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Whether a path exists on disk (swallows ENOENT and other stat errors). */
export async function pathExists(root: string, filePath: string): Promise<boolean> {
  const file = pathWithin(root, filePath);
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** Read a UTF-8 file, or `null` when it is missing or unreadable. */
export async function readTextFile(root: string, filePath: string): Promise<string | null> {
  const file = pathWithin(root, filePath);
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

export async function writeJsonFile<T>(root: string, filePath: string, data: T): Promise<void> {
  const file = pathWithin(root, filePath);
  await ensureDir(root, path.dirname(file));
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const tempPath = pathWithin(root, `${file}.${unique}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    await guardedCommit(() => rename(tempPath, file));
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function updateJsonFile<T>(
  root: string,
  filePath: string,
  fallback: T,
  updater: (current: T) => T | Promise<T>,
  lockOptions?: FileLockOptions
): Promise<T> {
  return updateJsonFileWithCommit(root, filePath, fallback, updater, async () => undefined, lockOptions);
}

/** Update a JSON file and run its commit hook before releasing the file lock. */
export async function updateJsonFileWithCommit<T>(
  root: string,
  filePath: string,
  fallback: T,
  updater: (current: T) => T | Promise<T>,
  afterCommit: (committed: T) => void | Promise<void>,
  lockOptions?: FileLockOptions
): Promise<T> {
  return withFileLock(root, filePath, async () => {
    const current = await readJsonFileForUpdate(root, filePath, fallback);
    const next = await updater(current);
    await writeJsonFile(root, filePath, next);
    await afterCommit(next);
    return next;
  }, lockOptions);
}

/** Run an operation while holding a cross-process lock associated with a file path. */
export async function withFileLock<T>(
  root: string,
  filePath: string,
  operation: () => T | Promise<T>,
  lockOptions?: FileLockOptions
): Promise<T> {
  const options = { ...DEFAULT_FILE_LOCK_OPTIONS, ...lockOptions };
  const lockPath = lockPathFor(pathWithin(root, filePath));
  const owner = await acquireFileLock(root, lockPath, options);
  try {
    return await operation();
  } finally {
    await releaseFileLock(root, lockPath, owner);
  }
}

/** Read a JSON file while holding the same lock used by its writers. */
export async function readJsonFileLocked<T, R>(
  root: string,
  filePath: string,
  fallback: T,
  operation: (current: T) => R | Promise<R>,
  lockOptions?: FileLockOptions
): Promise<R> {
  return withFileLock(root, filePath, async () => {
    return await operation(await readJsonFile(root, filePath, fallback));
  }, lockOptions);
}

export async function listFileNames(root: string, dir: string): Promise<string[]> {
  const target = pathWithin(root, dir);
  try {
    return await readdir(target);
  } catch {
    return [];
  }
}

export function safeRootPath(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath) || relativePath.includes("\0")) {
    throw new Error("Target path must be relative to the harness root.");
  }
  const resolved = containedPath(root, relativePath);
  if (!resolved) {
    throw new Error("Target path must stay inside the harness root.");
  }
  return resolved;
}
