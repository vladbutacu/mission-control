import path from "node:path";

import { classifyProviderFailure } from "../provider-failure.ts";
import { readJsonFile, updateJsonFile, writeJsonFile } from "../../infra/fs.ts";
import { ensureHarnessRepository } from "../../bootstrap/repository.ts";
import type { ModelPoolId, ToolId } from "../../types.ts";
import { emptyUsageSnapshots, type UsageSnapshot, type UsageSnapshots } from "./usage.ts";

function usagePath(root: string): string {
  return path.join(root, "data", "state", "usage-snapshots.json");
}

function sameTarget(a: UsageSnapshot, toolId: ToolId, modelPoolId?: ModelPoolId): boolean {
  return a.toolId === toolId && (a.modelPoolId ?? undefined) === (modelPoolId ?? undefined);
}

export async function loadUsageSnapshots(root: string): Promise<UsageSnapshots> {
  await ensureHarnessRepository(root);
  return readJsonFile<UsageSnapshots>(root, usagePath(root), emptyUsageSnapshots());
}

export async function saveUsageSnapshots(root: string, usage: UsageSnapshots): Promise<void> {
  await writeJsonFile(root, usagePath(root), usage);
}

/** Atomically replace fetched account snapshots while preserving runtime pool markers. */
export async function mergeRefreshedUsageSnapshots(
  root: string,
  snapshots: UsageSnapshot[],
  refreshedToolIds: Set<ToolId>
): Promise<UsageSnapshots> {
  await ensureHarnessRepository(root);
  return updateJsonFile<UsageSnapshots>(root, usagePath(root), emptyUsageSnapshots(), (current) => ({
    snapshots: [
      ...current.snapshots.filter((snapshot) => snapshot.source !== "cli" || snapshot.modelPoolId !== undefined || !refreshedToolIds.has(snapshot.toolId)),
      ...snapshots
    ],
    refreshedAt: new Date().toISOString()
  }));
}

export async function clearRuntimePoolExhaustion(
  root: string,
  toolId: ToolId,
  modelPoolId: ModelPoolId
): Promise<void> {
  await ensureHarnessRepository(root);
  await updateJsonFile<UsageSnapshots>(root, usagePath(root), emptyUsageSnapshots(), (current) => ({
    ...current,
    snapshots: current.snapshots.filter((snapshot) =>
      !(snapshot.source === "cli" && snapshot.windowLabel === "runtime-detected" &&
        snapshot.toolId === toolId && snapshot.modelPoolId === modelPoolId)
    )
  }));
}

/** Insert or replace the snapshot for a tool (and optional model pool). */
export async function upsertUsageSnapshot(root: string, snapshot: UsageSnapshot): Promise<UsageSnapshots> {
  await ensureHarnessRepository(root);
  return updateJsonFile<UsageSnapshots>(root, usagePath(root), emptyUsageSnapshots(), (current) => {
    const snapshots = current.snapshots.filter(
      (entry) => !sameTarget(entry, snapshot.toolId, snapshot.modelPoolId)
    );
    snapshots.push(snapshot);
    return { snapshots, refreshedAt: new Date().toISOString() };
  });
}

/**
 * Detect credit/quota exhaustion from an agent turn's blocked reason.
 * When detected, write an exhausted usage snapshot so the optimizer skips
 * the tool/pool on subsequent routing attempts.
 *
 * Returns true when exhaustion was detected and recorded.
 */
export async function markPoolExhaustedFromFailure(
  root: string,
  toolId: ToolId,
  modelPoolId: ModelPoolId,
  blockedReason: string | undefined
): Promise<boolean> {
  if (!blockedReason) return false;
  const failure = classifyProviderFailure(blockedReason);
  if (failure?.reason !== "credits-exhausted") return false;

  const now = new Date();
  const resetSeconds = failure.resetAt ? Math.floor(Date.parse(failure.resetAt) / 1000) : undefined;
  await upsertUsageSnapshot(root, {
    toolId,
    modelPoolId,
    used: 0,
    usedPercent: 100,
    windowLabel: "runtime-detected",
    ...(resetSeconds !== undefined && Number.isFinite(resetSeconds) ? { resetsAt: resetSeconds } : {}),
    fetchedAt: now.toISOString(),
    source: "cli"
  });
  console.log(`usage: marked ${toolId}/${modelPoolId} exhausted (runtime detection)`);
  return true;
}

/**
 * Clear runtime-detected exhaustion snapshots whose cooldown has expired.
 * Called during usage refresh so stale blocks don't persist indefinitely.
 */
export async function clearExpiredRuntimeExhaustion(root: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await updateJsonFile<UsageSnapshots>(root, usagePath(root), emptyUsageSnapshots(), (current) => ({
    ...current,
    snapshots: current.snapshots.filter((snapshot) =>
      snapshot.source !== "cli" || snapshot.resetsAt === undefined || snapshot.resetsAt > now
    )
  }));
}
