import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { createStateBackup, verifyStateBackup } from "./archive.ts";
import { withStateWriteLease } from "./coordination.ts";
import { withBackupLockReclaim } from "./lock-reclaim.ts";
import { emitStateChange } from "../infra/state-bus.ts";

const STATE_PATH = path.join("data", "state", "backup-schedule.json");
const SCHEDULE_LOCK_PATH = path.join("data", "state", ".backup-schedule.lock");
const ARCHIVE_PREFIX = "mission-control-state-";
const RECEIPT_PREFIX = ".mission-control-backup-";
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 24 * 365;
const MAX_RETENTION_COUNT = 30;

export interface BackupScheduleConfig {
  enabled: boolean;
  destination: string;
  intervalHours: number;
  retentionCount: number;
}

export interface BackupScheduleState extends BackupScheduleConfig {
  installationId: string;
  restorePaused: boolean;
  lastAttemptAt: string | null;
  lastSuccessfulBackup: { archivePath: string; completedAt: string } | null;
  latestFailure: { attemptedAt: string; message: string } | null;
  latestRotationFailure: { attemptedAt: string; message: string } | null;
}

export type ScheduledBackupResult =
  | { status: "success"; archivePath: string }
  | { status: "failure"; error: string }
  | { status: "busy" | "not-due" | "disabled" };

const DEFAULT_SCHEDULE: BackupScheduleState = {
  enabled: false,
  destination: "",
  intervalHours: 24,
  retentionCount: 7,
  installationId: "",
  restorePaused: false,
  lastAttemptAt: null,
  lastSuccessfulBackup: null,
  latestFailure: null,
  latestRotationFailure: null
};

const localRuns = new Set<string>();
const pendingRetries = new Set<string>();

function statePath(root: string): string {
  return path.join(root, STATE_PATH);
}

function validateConfig(config: BackupScheduleConfig): BackupScheduleConfig {
  if (typeof config.enabled !== "boolean") throw new Error("enabled must be a boolean.");
  if (typeof config.destination !== "string" || config.destination.includes("\0")) {
    throw new Error("destination must be a filesystem path.");
  }
  if (!Number.isInteger(config.intervalHours) || config.intervalHours < MIN_INTERVAL_HOURS || config.intervalHours > MAX_INTERVAL_HOURS) {
    throw new Error(`intervalHours must be an integer from ${MIN_INTERVAL_HOURS} to ${MAX_INTERVAL_HOURS}.`);
  }
  if (!Number.isInteger(config.retentionCount) || config.retentionCount < 1 || config.retentionCount > MAX_RETENTION_COUNT) {
    throw new Error(`retentionCount must be an integer from 1 to ${MAX_RETENTION_COUNT}.`);
  }
  if (config.enabled && !config.destination.trim()) throw new Error("destination is required when scheduled backups are enabled.");
  return {
    ...config,
    destination: config.destination.trim() ? path.resolve(config.destination.trim()) : ""
  };
}

function parseState(value: unknown): BackupScheduleState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_SCHEDULE };
  const record = value as Partial<BackupScheduleState>;
  try {
    const config = validateConfig({
      enabled: record.enabled === true,
      destination: typeof record.destination === "string" ? record.destination : "",
      intervalHours: record.intervalHours ?? DEFAULT_SCHEDULE.intervalHours,
      retentionCount: record.retentionCount ?? DEFAULT_SCHEDULE.retentionCount
    });
    return {
      ...config,
      installationId: typeof record.installationId === "string" ? record.installationId : "",
      restorePaused: record.restorePaused === true,
      lastAttemptAt: typeof record.lastAttemptAt === "string" ? record.lastAttemptAt : null,
      lastSuccessfulBackup:
        record.lastSuccessfulBackup &&
        typeof record.lastSuccessfulBackup.archivePath === "string" &&
        typeof record.lastSuccessfulBackup.completedAt === "string"
          ? record.lastSuccessfulBackup
          : null,
      latestFailure:
        record.latestFailure &&
        typeof record.latestFailure.attemptedAt === "string" &&
        typeof record.latestFailure.message === "string"
          ? record.latestFailure
          : null,
      latestRotationFailure:
        record.latestRotationFailure &&
        typeof record.latestRotationFailure.attemptedAt === "string" &&
        typeof record.latestRotationFailure.message === "string"
          ? record.latestRotationFailure
          : null
    };
  } catch {
    return { ...DEFAULT_SCHEDULE };
  }
}

async function writeState(root: string, state: BackupScheduleState): Promise<void> {
  await mkdir(path.dirname(statePath(root)), { recursive: true });
  const temp = `${statePath(root)}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, statePath(root));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function getBackupSchedule(root: string): Promise<BackupScheduleState> {
  try {
    return parseState(JSON.parse(await readFile(statePath(root), "utf8")) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_SCHEDULE };
    throw error;
  }
}

export async function configureBackupSchedule(
  root: string,
  config: BackupScheduleConfig
): Promise<BackupScheduleState> {
  return withStateWriteLease(root, "backup schedule configuration", async () => {
    const current = await getBackupSchedule(root);
    const updated = {
      ...current,
      ...validateConfig(config),
      installationId: current.installationId || randomUUID(),
      restorePaused: false,
      lastAttemptAt: null,
      latestFailure: null,
      latestRotationFailure: null
    };
    await writeState(root, updated);
    return updated;
  });
}

async function updateScheduleStatus(
  root: string,
  update: (state: BackupScheduleState) => BackupScheduleState
): Promise<BackupScheduleState> {
  return withStateWriteLease(root, "backup schedule status", async () => {
    const current = await getBackupSchedule(root);
    const updated = update(current);
    await writeState(root, updated);
    emitStateChange(["settings"]);
    return updated;
  });
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireScheduleLock(root: string, owner: string): Promise<(() => Promise<void>) | null> {
  const lockPath = path.join(root, SCHEDULE_LOCK_PATH);
  await mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, owner })}\n`, { flag: "wx", mode: 0o600 });
      return async () => {
        const content = await readFile(lockPath, "utf8").catch(() => "");
        try {
          if ((JSON.parse(content) as { owner?: unknown }).owner === owner) await rm(lockPath, { force: true });
        } catch {
          /* A replaced or damaged lock does not belong to this run. */
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale: boolean;
      let observedContents = "";
      try {
        observedContents = await readFile(lockPath, "utf8");
        const metadata = JSON.parse(observedContents) as { pid?: unknown };
        stale = typeof metadata.pid === "number" && !(await processAlive(metadata.pid));
      } catch {
        try {
          stale = Date.now() - (await stat(lockPath)).mtimeMs > 30_000;
        } catch {
          continue;
        }
      }
      if (!stale || attempt > 0) return null;
      await withBackupLockReclaim(lockPath, async () => {
        const current = await readFile(lockPath, "utf8").catch(() => "");
        if (current !== observedContents) return false;
        await rm(lockPath, { force: true });
        return true;
      });
    }
  }
  return null;
}

function backupIsDue(state: BackupScheduleState, root: string, now: number): boolean {
  if (pendingRetries.has(root)) return true;
  if (state.latestFailure && /another state backup or restore is already in progress|active writer\(s\) did not finish/i.test(state.latestFailure.message)) {
    return true;
  }
  if (!state.lastAttemptAt) return true;
  const last = Date.parse(state.lastAttemptAt);
  return !Number.isFinite(last) || now >= last + state.intervalHours * 60 * 60_000;
}

function archiveName(installationId: string, now: Date): string {
  const timestamp = now.toISOString().replaceAll(":", "").replaceAll(".", "-");
  return `${ARCHIVE_PREFIX}${installationId}-${timestamp}-${process.pid}-${randomUUID()}.mcbk`;
}

interface ArchiveReceipt {
  version: 1;
  installationId: string;
  archives: string[];
}

function receiptPath(destination: string, installationId: string): string {
  return path.join(destination, `${RECEIPT_PREFIX}${installationId}.json`);
}

async function writeReceipt(destination: string, receipt: ArchiveReceipt): Promise<void> {
  const file = receiptPath(destination, receipt.installationId);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readReceipt(destination: string, installationId: string): Promise<ArchiveReceipt> {
  try {
    const receipt = JSON.parse(await readFile(receiptPath(destination, installationId), "utf8")) as Partial<ArchiveReceipt>;
    if (receipt.version !== 1 || receipt.installationId !== installationId || !Array.isArray(receipt.archives)) {
      throw new Error("Scheduled backup ownership receipt is invalid.");
    }
    const ownedPrefix = `${ARCHIVE_PREFIX}${installationId}-`;
    if (receipt.archives.some((name) =>
      typeof name !== "string" ||
      path.basename(name) !== name ||
      !name.startsWith(ownedPrefix) ||
      !name.endsWith(".mcbk")
    )) {
      throw new Error("Scheduled backup ownership receipt contains an unsafe archive path.");
    }
    return { version: 1, installationId, archives: receipt.archives };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, installationId, archives: [] };
    throw error;
  }
}

async function rotateArchives(
  destination: string,
  installationId: string,
  newArchivePath: string,
  retentionCount: number
): Promise<void> {
  const receipt = await readReceipt(destination, installationId);
  const archiveNames = [...new Set([...receipt.archives, path.basename(newArchivePath)])];
  const candidates: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of archiveNames) {
    const file = path.join(destination, name);
    try {
      await verifyStateBackup(file);
      const info = await stat(file);
      if (info.isFile()) candidates.push({ name, mtimeMs: info.mtimeMs });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const expandedReceipt: ArchiveReceipt = { version: 1, installationId, archives: candidates.map(({ name }) => name) };
  await writeReceipt(destination, expandedReceipt);
  for (const item of candidates.slice(retentionCount)) {
    await rm(path.join(destination, item.name), { force: true });
  }
  await writeReceipt(destination, {
    version: 1,
    installationId,
    archives: candidates.slice(0, retentionCount).map(({ name }) => name)
  });
}

export async function runScheduledBackup(
  root: string,
  options: { force?: boolean; now?: Date; waitMs?: number } = {}
): Promise<ScheduledBackupResult> {
  const resolvedRoot = path.resolve(root);
  if (localRuns.has(resolvedRoot)) return { status: "busy" };
  localRuns.add(resolvedRoot);
  const owner = `${process.pid}-${randomUUID()}`;
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquireScheduleLock(resolvedRoot, owner);
    if (!release) return { status: "busy" };
    const state = await getBackupSchedule(resolvedRoot);
    if (!state.enabled) {
      pendingRetries.delete(resolvedRoot);
      return { status: "disabled" };
    }
    const attemptedAt = (options.now ?? new Date()).toISOString();
    if (!options.force && !backupIsDue(state, resolvedRoot, Date.parse(attemptedAt))) return { status: "not-due" };

    try {
      await mkdir(state.destination, { recursive: true });
      const archivePath = path.join(state.destination, archiveName(state.installationId, new Date(attemptedAt)));
      await createStateBackup(
        resolvedRoot,
        archivePath,
        options.waitMs === undefined ? {} : { waitMs: options.waitMs }
      );
      const completedAt = new Date().toISOString();
      await updateScheduleStatus(resolvedRoot, (current) => ({
        ...current,
        lastAttemptAt: attemptedAt,
        lastSuccessfulBackup: { archivePath, completedAt },
        latestFailure: null,
        latestRotationFailure: null
      }));
      pendingRetries.delete(resolvedRoot);
      try {
        await rotateArchives(state.destination, state.installationId, archivePath, state.retentionCount);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await updateScheduleStatus(resolvedRoot, (current) => ({
          ...current,
          latestRotationFailure: { attemptedAt: completedAt, message }
        }));
      }
      return { status: "success", archivePath };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const contention = /another state backup or restore is already in progress|active writer\(s\) did not finish|could not acquire the shared backup lock recovery guard/i.test(message);
      if (contention) pendingRetries.add(resolvedRoot);
      try {
        await updateScheduleStatus(resolvedRoot, (current) => ({
          ...current,
          lastAttemptAt: attemptedAt,
          latestFailure: { attemptedAt, message }
        }));
      } catch (statusError) {
        const statusMessage = statusError instanceof Error ? statusError.message : String(statusError);
        if (!/backup or restore is in progress/i.test(statusMessage)) throw statusError;
        pendingRetries.add(resolvedRoot);
      }
      return { status: "failure", error: message };
    }
  } finally {
    await release?.();
    localRuns.delete(resolvedRoot);
  }
}

export function startBackupScheduler(
  root: string,
  options: { checkIntervalMs?: number; onError?: (error: unknown) => void } = {}
): { stop(): Promise<void> } {
  let stopped = false;
  let inflight: Promise<void> | undefined;
  const checkIntervalMs = options.checkIntervalMs ?? 5_000;
  const check = (): void => {
    if (stopped || inflight) return;
    inflight = runScheduledBackup(root).then((result) => {
      if (result.status === "success") console.log(`backup: scheduled archive created at ${result.archivePath}`);
      else if (result.status === "failure") console.error(`backup: scheduled archive failed: ${result.error}`);
    }).catch((error: unknown) => {
      if (options.onError) options.onError(error);
      else console.error(error);
    }).finally(() => { inflight = undefined; });
  };
  check();
  const timer = setInterval(check, checkIntervalMs);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inflight;
    }
  };
}
