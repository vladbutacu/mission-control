import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { existsSync } from "node:fs";
import { switchDiagnostic, switchJournal } from "../../../scripts/update-switch.mjs";
import { verifiedInstallation } from "../../../scripts/update-installation.mjs";
import { claimAttempt, reconcileAttempt, transition, INSTALL_MS, type UpdateAttempt } from "../../../scripts/update-record.mjs";
import { isBehind, parseLatestVersion } from "./version.ts";
import { listAllRuns, updateRun } from "../tasks/runs.ts";
import { pauseTask } from "../tasks/tasks.ts";
import { abortAllInflightTurns, abortInflightTurn, listInflightTaskIds } from "../../runtime/sessions.ts";

const NPM_REGISTRY = "https://registry.npmjs.org";
const REGISTRY_TTL_MS = 6 * 60 * 60 * 1000;
const STATUS_TTL_MS = 60 * 60 * 1000;
const IDLE_POLL_MS = 15_000;

/** Minimal fetch shape for the npm registry lookup. The global fetch satisfies it. */
export interface RegistryFetch {
  (url: string): Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

export interface UpdateOutcome {
  result: "ok" | "failed";
  from: string | null;
  to: string | null;
  at: string;
  message?: string;
}

export interface VersionStatus {
  installed: string | null;
  latest: string | null;
  behind: boolean;
  fetchedAt: string | null;
  canSelfUpdate: boolean;
  lastUpdate: UpdateOutcome | null;
  attempt?: UpdateAttempt | null;
  recoveryDiagnostic?: "retired_cleanup_failed" | "switch_pending" | null;
}

interface RegistryVersion {
  version: string | null;
  fetchedAt: string | null;
}

let registryCache: RegistryVersion | null = null;
let registryRequest: Promise<RegistryVersion | null> | null = null;

/** Test hook: drop the in-process registry cache. */
export function resetVersionCache(): void {
  registryCache = null;
}

async function requestLatestVersion(packageName: string, fetchFn?: RegistryFetch): Promise<RegistryVersion | null> {
  const url = `${NPM_REGISTRY}/${packageName}/latest`;
  try {
    const response = await (fetchFn ? fetchFn(url) : fetch(url, { signal: AbortSignal.timeout(8_000) }));
    if (!response.ok) return null;
    const version = parseLatestVersion(await response.text());
    if (!version) return null;
    registryCache = { version, fetchedAt: new Date().toISOString() };
    return registryCache;
  } catch {
    return null;
  }
}

/** Resolve the latest published version for a package, with a TTL cache. */
export async function fetchLatestVersion(
  packageName: string | null,
  fetchFn?: RegistryFetch,
  refresh = false
): Promise<RegistryVersion> {
  if (!refresh && registryCache?.fetchedAt && Date.now() - Date.parse(registryCache.fetchedAt) < REGISTRY_TTL_MS) {
    return registryCache;
  }

  if (packageName) {
    registryRequest ??= requestLatestVersion(packageName, fetchFn).finally(() => {
      registryRequest = null;
    });
    const latest = await registryRequest;
    if (latest) return latest;
  }

  if (refresh) throw new Error("Could not check npm for updates. Try again.");
  return registryCache ?? { version: null, fetchedAt: null };
}

export interface VersionStatusDeps {
  root?: string;
  packageRoot: string;
  packageName: string | null;
  installed: string | null;
  fetch?: RegistryFetch;
  refresh?: boolean;
}

/** Build the version status the header pill renders from. */
export async function getVersionStatus(deps: VersionStatusDeps): Promise<VersionStatus> {
  const latest = await fetchLatestVersion(deps.packageName, deps.fetch, deps.refresh);
  return {
    installed: deps.installed,
    latest: latest.version,
    behind: isBehind(deps.installed ?? "", latest.version ?? ""),
    fetchedAt: latest.fetchedAt,
    canSelfUpdate: (!deps.root || !existsSync(switchJournal(deps.root))) && await canSelfUpdate(deps.packageRoot, deps.packageName, deps.installed),
    recoveryDiagnostic: deps.root ? switchDiagnostic(switchJournal(deps.root), deps.packageRoot) : null,
    lastUpdate: null
  };
}

async function canSelfUpdate(packageRoot: string, packageName: string | null, installed: string | null): Promise<boolean> {
  if (!packageName || !installed) return false;
  return verifiedInstallation(packageRoot, packageName);
}

/** True when nothing is running: no active runs and no inflight agent turns. */
export async function isSystemIdle(root: string): Promise<boolean> {
  const runs = await listAllRuns(root);
  if (runs.some((run) => run.status === "running")) return false;
  return listInflightTaskIds().length === 0;
}

/**
 * Pause every running run and abort inflight turns so an update can proceed.
 * Runs are paused (resumable), not destroyed; reconciliation on next boot
 * recovers interrupted work.
 */
export async function stopAllWork(root: string): Promise<{ runs: number; aborted: number }> {
  const runs = await listAllRuns(root);
  const active = runs.filter((run) => run.status === "running");
  const completedAt = new Date().toISOString();
  let aborted = 0;
  for (const run of active) {
    if (run.taskId && abortInflightTurn(run.taskId)) aborted += 1;
    if (run.taskId) {
      // Pause best-effort: an orphaned run may reference a task that no longer
      // exists, but the run itself still needs to be marked stopped below.
      try {
        await pauseTask(root, run.taskId, { completedAt, blockedReason: "Stopped for app update", runId: run.id });
      } catch {
        /* task missing; the run update below is the authoritative stop */
      }
    }
    await updateRun(root, run.id, { status: "paused", completedAt, blockedReason: "Stopped for app update" });
  }
  // Backstop for inflight turns not tied to a persisted running run.
  abortAllInflightTurns();
  return { runs: active.length, aborted };
}

export function updateStatusPath(root: string): string {
  return path.join(root, ".mission-control", "update-status.json");
}

/** Read a fresh (<=1h) update outcome written by the detached updater, else null. */
export async function readUpdateOutcome(root: string): Promise<UpdateOutcome | null> {
  try {
    const parsed = JSON.parse(await readFile(updateStatusPath(root), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const o = parsed as Record<string, unknown>;
    const result = o["result"];
    const at = o["at"];
    if (result !== "ok" && result !== "failed") return null;
    if (typeof at !== "string") return null;
    const age = Date.now() - Date.parse(at);
    if (!Number.isFinite(age) || age > STATUS_TTL_MS || age < -60_000) return null;
    const outcome: UpdateOutcome = {
      result,
      at,
      from: typeof o["from"] === "string" ? (o["from"] as string) : null,
      to: typeof o["to"] === "string" ? (o["to"] as string) : null
    };
    if (typeof o["message"] === "string") outcome.message = o["message"] as string;
    return outcome;
  } catch {
    return null;
  }
}

export async function writeUpdateOutcome(root: string, outcome: UpdateOutcome): Promise<void> {
  await mkdir(path.dirname(updateStatusPath(root)), { recursive: true });
  await writeFile(updateStatusPath(root), JSON.stringify(outcome, null, 2));
}

export interface ApplyContext {
  root: string;
  packageRoot: string;
  packageName: string;
  fromVersion: string | null;
  targetVersion?: string;
  attemptId?: string;
  capability?: string;
  returnRoute?: string;
  /** Spawn the detached updater. Override in tests. Defaults to a real detached spawn. */
  spawnUpdater?: (script: string, env: NodeJS.ProcessEnv) => boolean;
  /** Schedule process exit after the updater is spawned. Override in tests. */
  scheduleExit?: () => void;
}

/** Claim before spawning. Preparation leaves the current service running. */
export async function applyUpdate(ctx: ApplyContext, mode: "now" | "idle" = "now"): Promise<{ spawned: boolean }> {
  const attempt = ctx.attemptId
    ? { id: ctx.attemptId }
    : claimAttempt(ctx.root, ctx.fromVersion ?? "", ctx.targetVersion ?? "", mode, ctx.packageRoot);
  if (!attempt) return { spawned: false };
  let directory: string | undefined;
  try {
    directory = await mkdtemp(path.join(os.tmpdir(), "mc-apply-update-"));
    const script = path.join(directory, "apply-update.mjs");
    await Promise.all(["apply-update.mjs", "update-record.mjs", "update-prepare.mjs", "update-handoff.mjs", "update-switch.mjs", "update-cutover.mjs", "update-ready.mjs", "update-watch.mjs", "update-installation.mjs"].map(name =>
      copyFile(path.join(ctx.packageRoot, "scripts", name), path.join(directory!, name))));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MC_UPDATE_MODE: mode,
      MC_UPDATE_CAPABILITY: ctx.capability ?? "",
      MC_UPDATE_ROUTE: ctx.returnRoute ?? "/",
      MC_UPDATE_PACKAGE: ctx.packageName,
      MC_UPDATE_ORIG_ROOT: ctx.packageRoot,
      MC_UPDATE_HARNESS_ROOT: ctx.root,
      MC_UPDATE_ATTEMPT: attempt.id,
      MC_UPDATE_TARGET_VERSION: ctx.targetVersion ?? "",
      MC_UPDATE_FROM_VERSION: ctx.fromVersion ?? ""
    };
    if (!(ctx.spawnUpdater ?? defaultSpawnUpdater)(script, env)) throw new Error("spawn failed");
    return { spawned: true };
  } catch {
    transition(ctx.root, attempt.id, { stage: "finished", result: "failed", diagnostic: "spawn_failed" });
    if (directory) await rm(directory, { recursive: true, force: true });
    return { spawned: false };
  }
}

export function claimUpdate(root: string, from: string, to: string, mode: "now" | "idle", installation: string) {
  return claimAttempt(root, from, to, mode, installation);
}

export function currentUpdate(root: string): UpdateAttempt | null {
  return reconcileAttempt(root);
}

function defaultSpawnUpdater(script: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const child = spawn(process.execPath, [script], { detached: true, stdio: "ignore", env });
    child.once("close", () => {
      const root = env["MC_UPDATE_HARNESS_ROOT"];
      const id = env["MC_UPDATE_ATTEMPT"];
      if (root && id) transition(root, id, { stage: "finished", result: "failed", diagnostic: "helper_lost" });
      void rm(path.dirname(script), { recursive: true, force: true });
    });
    child.once("error", () => { /* close handles cleanup and the attempt */ });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

let idleCtx: ApplyContext | null = null;
let idleTimer: NodeJS.Timeout | null = null;

/** Queue an update to apply automatically on the next idle transition. */
export function queueIdleUpdate(ctx: ApplyContext): void {
  idleCtx = ctx;
  if (idleTimer) return;
  idleTimer = setInterval(() => {
    void pollIdleUpdateNow();
  }, IDLE_POLL_MS);
  idleTimer.unref?.();
}

export function hasQueuedIdleUpdate(): boolean {
  return idleCtx !== null;
}

export function cancelIdleUpdate(): void {
  if (idleCtx?.attemptId) {
    transition(idleCtx.root, idleCtx.attemptId, { stage: "finished", result: "failed", diagnostic: "cancelled" });
  }
  idleCtx = null;
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
}

/** One idle check. Exported so tests and the interval share a single path. */
export async function pollIdleUpdateNow(): Promise<void> {
  if (!idleCtx) return;
  const ctx = idleCtx;
  if (!(await isSystemIdle(ctx.root))) return;
  idleCtx = null;
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
  if (ctx.attemptId) transition(ctx.root, ctx.attemptId, { stage: "preparing", deadlineAt: new Date(Date.now() + INSTALL_MS).toISOString() });
  await applyUpdate(ctx, "idle");
}
