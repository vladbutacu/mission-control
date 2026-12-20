import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadAllWorkflows } from "../workflows/index.ts";
import { isDaemonQueueCandidate } from "../tasks/status.ts";
import type { HarnessRun, HarnessTask } from "../types.ts";
import { flushOperationalTaskEvents, recordOperationalEvent } from "../tasks/history.ts";

async function walkJsonFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Restore staging contains a symbolic link: ${file}`);
    if (entry.isDirectory()) files.push(...(await walkJsonFiles(file)));
    else if (entry.isFile() && entry.name.endsWith(".json")) files.push(file);
  }
  return files;
}

async function listRunIndexes(stateRoot: string): Promise<string[]> {
  return (await walkJsonFiles(stateRoot)).filter((file) => path.basename(file) === "runs.json");
}

export async function normalizeRestoredWork(stageRoot: string): Promise<void> {
  const { restorePendingComment } = await import("../../autonomy/job-recovery.ts");
  await restorePendingComment(stageRoot);
  const stateRoot = path.join(stageRoot, "data", "state");
  const backupSchedulePath = path.join(stateRoot, "backup-schedule.json");
  try {
    const schedule = JSON.parse(await readFile(backupSchedulePath, "utf8")) as {
      enabled?: unknown;
      installationId?: unknown;
      restorePaused?: unknown;
    };
    schedule.enabled = false;
    schedule.installationId = randomUUID();
    schedule.restorePaused = true;
    await writeFile(backupSchedulePath, `${JSON.stringify(schedule, null, 2)}\n`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Cannot restore backup schedule: ${(error as Error).message}`);
    }
  }

  const tasksPath = path.join(stateRoot, "tasks.json");
  let tasks: HarnessTask[] = [];
  try {
    const raw = JSON.parse(await readFile(tasksPath, "utf8")) as unknown;
    if (!Array.isArray(raw)) throw new Error("Task history must be a JSON array.");
    tasks = raw as HarnessTask[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Cannot restore task history: ${(error as Error).message}`);
  }

  // Verify queued history against the archived task state before recovery changes its hash.
  await flushOperationalTaskEvents(stageRoot, tasks);

  const runningTaskIds = new Set<string>();
  const recoveredTasks: Array<{ task: HarnessTask; outcome: "interrupted" | "paused" }> = [];
  const changedAt = new Date().toISOString();
  for (const file of await listRunIndexes(stateRoot)) {
    const runs = JSON.parse(await readFile(file, "utf8")) as HarnessRun[];
    if (!Array.isArray(runs)) throw new Error(`Invalid run index: ${path.relative(stageRoot, file)}`);
    let changed = false;
    for (const run of runs) {
      if (run?.status !== "running") continue;
      changed = true;
      runningTaskIds.add(run.taskId);
      run.status = "interrupted";
      run.completedAt = changedAt;
      run.blockedReason = "Restored from a state backup. Reconcile this attempt before resuming.";
    }
    if (changed) await writeFile(file, `${JSON.stringify(runs, null, 2)}\n`, "utf8");
  }

  const workflows = await loadAllWorkflows(stageRoot);
  for (const task of tasks) {
    if (!task) continue;
    if (task.workspacePath) delete task.workspacePath;
    if (task.pendingForgeHandoffRunId) delete task.pendingForgeHandoffRunId;
    if (task.resolution || !task.workflowRun || task.pausedAt || task.interruptedAt || task.blockedReason) continue;
    const running = runningTaskIds.has(task.id);
    let queued = false;
    const workflow = workflows.get(task.workflowRun.workflowId);
    if (workflow) queued = isDaemonQueueCandidate(task, workflow);
    if (!running && !queued) continue;
    const { currentActivity: _activity, ...rest } = task;
    Object.assign(task, rest, running ? { interruptedAt: changedAt, updatedAt: changedAt } : { pausedAt: changedAt, updatedAt: changedAt });
    recoveredTasks.push({ task, outcome: running ? "interrupted" : "paused" });
    delete (task as Partial<HarnessTask>).currentActivity;
  }
  if (tasks.length) await writeFile(tasksPath, `${JSON.stringify(tasks, null, 2)}\n`, "utf8");
  for (const { task, outcome } of recoveredTasks) {
    await recordOperationalEvent(stageRoot, {
      id: `restore:${task.id}:${changedAt}`,
      eventTime: changedAt,
      actor: "system",
      action: "restore_recovery_required",
      outcome,
      summary: outcome === "interrupted"
        ? "Restored an interrupted task for operator reconciliation."
        : "Paused a queued task after restoring the installation.",
      taskId: task.id,
      taskTitle: task.title,
      ...(task.projectId ? { projectId: task.projectId } : {}),
      ...(task.runId ? { runId: task.runId } : {})
    });
  }

  const intakeDir = path.join(stateRoot, "intake-sessions");
  for (const file of await walkJsonFiles(intakeDir)) {
    const session = JSON.parse(await readFile(file, "utf8")) as { queue?: Array<Record<string, unknown>>; updatedAt?: string };
    let changed = false;
    for (const item of session.queue ?? []) {
      if (item["status"] !== "pending" && item["status"] !== "running") continue;
      item["status"] = "failed";
      item["completedAt"] = changedAt;
      item["error"] = "Restored from a state backup. Retry this intake item to run it.";
      delete item["activity"];
      delete item["lastActivityAt"];
      changed = true;
    }
    if (changed) {
      session.updatedAt = changedAt;
      await writeFile(file, `${JSON.stringify(session, null, 2)}\n`, "utf8");
    }
  }

  for (const file of await walkJsonFiles(stateRoot)) {
    if (!file.endsWith(`${path.sep}autonomy-jobs.json`)) continue;
    const jobs = JSON.parse(await readFile(file, "utf8")) as Array<{ status?: string; runMode?: string }>;
    if (!Array.isArray(jobs)) throw new Error(`Invalid autonomy job list: ${path.relative(stageRoot, file)}`);
    let changed = false;
    for (const job of jobs) {
      if (job?.status === "active" && job.runMode === "automatic") {
        job.status = "paused";
        changed = true;
      }
    }
    if (changed) await writeFile(file, `${JSON.stringify(jobs, null, 2)}\n`, "utf8");
  }
}

export async function validateRestoredJson(stageRoot: string): Promise<void> {
  for (const base of [path.join(stageRoot, "data", "state"), path.join(stageRoot, "data", "runs")]) {
    for (const file of await walkJsonFiles(base)) {
      try {
        JSON.parse(await readFile(file, "utf8")) as unknown;
      } catch {
        throw new Error(`Backup contains invalid JSON: ${path.relative(stageRoot, file)}`);
      }
    }
  }
}
