import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { withBackupLockReclaim } from "./lock-reclaim.ts";

const STATE_DIR = path.join("data", "state");
const WRITERS_DIR = path.join(STATE_DIR, ".backup-writers");
const EXCLUSIVE_LOCK = path.join(STATE_DIR, ".backup-exclusive.lock");
const RETRY_MS = 25;
const STALE_METADATA_MS = 30_000;

interface LeaseContext {
  root: string;
  owner: string;
  rootActive: boolean;
  children: number;
  backupExclusive: boolean;
  drainWaiters: Array<() => void>;
}

interface LeaseFrame {
  context: LeaseContext;
  active: boolean;
  root: boolean;
}

export type BackupRelease = () => Promise<void>;
const writerContext = new AsyncLocalStorage<LeaseFrame>();
const contextForRelease = new WeakMap<BackupRelease, LeaseContext>();

function writerPath(root: string, owner: string): string {
  return path.join(root, WRITERS_DIR, `${owner}.json`);
}

function signalDrained(context: LeaseContext): void {
  if (context.children !== 0) return;
  for (const resolve of context.drainWaiters.splice(0)) resolve();
}

async function waitForChildren(context: LeaseContext): Promise<void> {
  while (context.children > 0) {
    await new Promise<void>((resolve) => context.drainWaiters.push(resolve));
  }
}

function releaseChild(frame: LeaseFrame): void {
  if (!frame.active || frame.root) return;
  frame.active = false;
  frame.context.children -= 1;
  signalDrained(frame.context);
}

async function pidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function activeWriters(root: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(path.join(root, WRITERS_DIR));
  } catch {
    return [];
  }
  const active: string[] = [];
  for (const name of names) {
    const file = writerPath(root, name.replace(/\.json$/, ""));
    try {
      const metadata = JSON.parse(await readFile(file, "utf8")) as { pid?: unknown };
      if (typeof metadata.pid === "number" && await pidAlive(metadata.pid)) {
        active.push(name);
      } else {
        await rm(file, { force: true });
      }
    } catch {
      try {
        const info = await stat(file);
        if (Date.now() - info.mtimeMs > STALE_METADATA_MS) await rm(file, { force: true });
        else active.push(name);
      } catch {
        /* lease disappeared between the read and stat */
      }
    }
  }
  return active;
}

async function removeLease(root: string, owner: string): Promise<void> {
  await rm(writerPath(root, owner), { force: true });
}

/** Hold a cross-process lease around one complete operation that can mutate managed state. */
export async function acquireStateWriteLease(root: string, operation: string): Promise<BackupRelease> {
  const resolvedRoot = path.resolve(root);
  await mkdir(path.join(resolvedRoot, WRITERS_DIR), { recursive: true });
  const owner = `${process.pid}-${randomUUID()}`;
  const lease = writerPath(resolvedRoot, owner);
  await writeFile(lease, `${JSON.stringify({ pid: process.pid, operation, startedAt: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
  try {
    await readFile(path.join(resolvedRoot, EXCLUSIVE_LOCK));
    throw new Error("A state backup or restore is in progress; this write was refused.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      await rm(lease, { force: true });
      throw error;
    }
  }

  const context: LeaseContext = {
    root: resolvedRoot,
    owner,
    rootActive: true,
    children: 0,
    backupExclusive: false,
    drainWaiters: []
  };
  const rootFrame: LeaseFrame = { context, active: true, root: true };
  let released = false;
  const release: BackupRelease = async () => {
    if (released) return;
    released = true;
    rootFrame.active = false;
    context.rootActive = false;
    await waitForChildren(context);
    await removeLease(resolvedRoot, owner);
  };
  contextForRelease.set(release, context);
  Object.defineProperty(release, "rootFrame", { value: rootFrame });
  return release;
}

/** Establish the async context for an already-acquired lease across callbacks such as Express next(). */
export function runInStateWriteContext<T>(root: string, release: BackupRelease, work: () => T): T {
  const context = contextForRelease.get(release);
  if (!context || context.root !== path.resolve(root) || !context.rootActive) {
    throw new Error("State writer lease is no longer active.");
  }
  const rootFrame = (release as BackupRelease & { rootFrame: LeaseFrame }).rootFrame;
  return writerContext.run(rootFrame, work);
}

export async function withStateWriteLease<T>(
  root: string,
  operation: string,
  work: () => T | Promise<T>
): Promise<T> {
  const resolvedRoot = path.resolve(root);
  const current = writerContext.getStore();
  if (current?.active && current.context.root === resolvedRoot) {
    if (current.context.backupExclusive && current.root) {
      throw new Error("A state backup or restore is in progress; new writes were refused.");
    }
    current.context.children += 1;
    const childFrame: LeaseFrame = { context: current.context, active: true, root: false };
    try {
      return await writerContext.run(childFrame, work);
    } finally {
      releaseChild(childFrame);
    }
  }

  const release = await acquireStateWriteLease(resolvedRoot, operation);
  try {
    return await runInStateWriteContext(resolvedRoot, release, work);
  } finally {
    await release();
  }
}

/** Prevent new writers and wait for existing cooperating operations to drain. */
export async function acquireStateBackupLock(
  root: string,
  options: { waitMs?: number } = {}
): Promise<BackupRelease> {
  const resolvedRoot = path.resolve(root);
  await mkdir(path.join(resolvedRoot, STATE_DIR), { recursive: true });
  const lock = path.join(resolvedRoot, EXCLUSIVE_LOCK);
  const owner = `${process.pid}-${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lock, `${JSON.stringify({ pid: process.pid, owner, startedAt: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale: boolean;
      let observedContents = "";
      try {
        observedContents = await readFile(lock, "utf8");
        const metadata = JSON.parse(observedContents) as { pid?: unknown };
        stale = typeof metadata.pid === "number" && !(await pidAlive(metadata.pid));
      } catch {
        try {
          const info = await stat(lock);
          stale = Date.now() - info.mtimeMs > STALE_METADATA_MS;
        } catch {
          stale = true;
        }
      }
      if (stale && attempt === 0) {
        await withBackupLockReclaim(lock, async () => {
          const currentContents = await readFile(lock, "utf8").catch(() => "");
          if (currentContents !== observedContents) return false;
          await rm(lock, { force: true });
          return true;
        });
        continue;
      }
      throw new Error("Another state backup or restore is already in progress.");
    }
  }

  const frame = writerContext.getStore();
  const inherited = frame?.active && frame.context.root === resolvedRoot ? frame.context : undefined;
  if (inherited) inherited.backupExclusive = true;
  const deadline = Date.now() + (options.waitMs ?? 10_000);
  try {
    for (;;) {
      if (inherited) await waitForChildren(inherited);
      const active = (await activeWriters(resolvedRoot)).filter((name) => name !== `${inherited?.owner}.json`);
      if (!active.length) break;
      if (Date.now() >= deadline) {
        throw new Error(`Could not create a consistent backup: active writer(s) did not finish: ${active.join(", ")}.`);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  } catch (error) {
    if (inherited) inherited.backupExclusive = false;
    const metadata = await readFile(lock, "utf8").catch(() => "");
    if (metadata.includes(owner)) await rm(lock, { force: true });
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (inherited) inherited.backupExclusive = false;
    const metadata = await readFile(lock, "utf8").catch(() => "");
    if (metadata.includes(owner)) await rm(lock, { force: true });
  };
}

export { EXCLUSIVE_LOCK as BACKUP_EXCLUSIVE_LOCK_PATH };
