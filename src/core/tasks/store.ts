import path from "node:path";
import { prepareDescriptionForMarkdown, sanitizeAgentMessageBody } from "../agents/output.ts";
import { reconcileTaskConditions } from "../agents/provider-conditions.ts";
import { ensureRepositoryReady } from "../bootstrap/repository.ts";
import { readJsonFile, readJsonFileLocked, updateJsonFile, updateJsonFileWithCommit } from "../infra/fs.ts";
import { emitStateChange, taskActivityScope, taskScopes, type StateScope } from "../infra/state-bus.ts";
import { normalizeLegacyProposalTicket } from "../proposals/ticket.ts";
import type { HarnessTask } from "../types.ts";
import { loadAllWorkflows, type WorkflowDefinition } from "../workflows/index.ts";
import { normalizeTaskWorkflowRun } from "../workflows/run.ts";
import { EntityNotFoundError } from "./errors.ts";
import { migrateLegacyTaskStatus } from "./status.ts";
import { flushReviewTaskTransitions, queueReviewTaskTransition } from "./review-inbox.ts";
import { reviewRequestsForTask } from "./review-identity.ts";
import { flushOperationalTaskEvents, queueOperationalTaskEvent, type OperationalHistoryInput } from "./history.ts";

function tasksPath(root: string): string {
  return path.join(root, "data", "state", "tasks.json");
}

export function hasUnresolvedWorkflowTasks(root: string, workflowId: string): Promise<boolean> {
  return readJsonFileLocked<HarnessTask[], boolean>(root, tasksPath(root), [], (tasks) =>
    tasks.some((task) => !task.resolution && task.workflowRun?.workflowId === workflowId));
}

function now(): string {
  return new Date().toISOString();
}

function repairTaskContent(task: HarnessTask): { task: HarnessTask; changed: boolean } {
  const description = task.description
    ? prepareDescriptionForMarkdown(task.description)
    : task.description;
  const messages = task.messages
    ?.map((message) => {
      const body = sanitizeAgentMessageBody(message.body).trim();
      return body === message.body ? message : { ...message, body };
    })
    .filter((message) => message.body.length > 0);
  const descriptionChanged = description !== task.description;
  const messagesChanged =
    (messages?.length ?? 0) !== (task.messages?.length ?? 0) ||
    (messages?.some((m, i) => m.body !== task.messages?.[i]?.body) ?? false);
  if (!descriptionChanged && !messagesChanged) {
    return { task, changed: false };
  }
  return {
    task: {
      ...task,
      ...(descriptionChanged ? { description } : {}),
      ...(messagesChanged ? { messages } : {})
    },
    changed: true
  };
}

function normalizeTasks(tasks: HarnessTask[], workflows: Map<string, WorkflowDefinition>): {
  tasks: HarnessTask[];
  changed: boolean;
} {
  let changed = false;
  const normalized = tasks.map((task) => {
    const legacy = normalizeLegacyProposalTicket(task);
    if (legacy.changed) changed = true;
    const withWorkflow = migrateLegacyTaskStatus(normalizeTaskWorkflowRun(legacy.task, workflows));
    const repaired = repairTaskContent(withWorkflow);
    if (repaired.changed) changed = true;
    return repaired.task;
  });
  return { tasks: normalized, changed };
}

/** Inspection must not normalize stored tasks or flush pending history events. */
export function readStoredTasks(root: string) {
  return readJsonFile<HarnessTask[]>(root, tasksPath(root), []);
}

export async function listTasks(root: string): Promise<HarnessTask[]> {
  await ensureRepositoryReady(root);
  const workflows = await loadAllWorkflows(root);
  const normalized = await readJsonFileLocked<HarnessTask[], ReturnType<typeof normalizeTasks>>(
    root,
    tasksPath(root),
    [],
    async (tasks) => {
      await flushOperationalTaskEvents(root, tasks);
      return normalizeTasks(tasks, workflows);
    }
  );
  if (!normalized.changed) return normalized.tasks;
  return updateJsonFile<HarnessTask[]>(root, tasksPath(root), [], (current) => normalizeTasks(current, workflows).tasks);
}

export async function getTask(root: string, taskId: string): Promise<HarnessTask | undefined> {
  const tasks = await listTasks(root);
  return tasks.find((task) => task.id === taskId);
}

async function mutateTasks(
  root: string,
  updater: (tasks: HarnessTask[]) => HarnessTask[] | Promise<HarnessTask[]>
): Promise<HarnessTask[]> {
  await ensureRepositoryReady(root);
  const workflows = await loadAllWorkflows(root);
  return updateJsonFileWithCommit<HarnessTask[]>(
    root,
    tasksPath(root),
    [],
    async (current) => {
      await flushOperationalTaskEvents(root, current);
      return updater(normalizeTasks(current, workflows).tasks);
    },
    async (tasks) => {
      await flushReviewTaskTransitions(root, tasks);
      await flushOperationalTaskEvents(root, tasks);
    }
  );
}

export async function insertTask(root: string, task: HarnessTask): Promise<void> {
  await mutateTasks(root, async (tasks) => {
    await queueReviewTaskTransition(root, undefined, task);
    return [task, ...tasks];
  });
  emitStateChange(taskScopes(task.id));
}

/** Insert a reserved task ID once, including across process restarts. */
export async function insertTaskOnce(root: string, task: HarnessTask): Promise<{ task: HarnessTask; inserted: boolean }> {
  let inserted = false;
  const tasks = await mutateTasks(root, async current => {
    if (current.some(item => item.id === task.id)) return current;
    await queueReviewTaskTransition(root, undefined, task);
    inserted = true;
    return [task, ...current];
  });
  const result = tasks.find(item => item.id === task.id);
  if (!result) throw Error("Task was not saved.");
  if (inserted) emitStateChange(taskScopes(task.id));
  return { task: result, inserted };
}

export async function deleteTask(root: string, taskId: string): Promise<HarnessTask> {
  let deleted: HarnessTask | undefined;
  await mutateTasks(root, async (tasks) => {
    const index = tasks.findIndex((task) => task.id === taskId);
    if (index === -1) throw new EntityNotFoundError("task", taskId);
    [deleted] = tasks.splice(index, 1);
    await queueReviewTaskTransition(root, deleted, undefined);
    return tasks;
  });
  await reconcileTaskConditions(root).catch(error => console.warn("Could not retire deleted task warnings", error));
  emitStateChange(["chrome", "tasks"]);
  return deleted!;
}

/**
 * Rewrite a path that is exactly the old project root, or nested beneath it, to
 * the new root. Returns the original value when it is unrelated, so unrelated
 * targets and other projects' paths are left untouched.
 */
function repointPath(value: string | undefined, oldPath: string, newPath: string): string | undefined {
  if (!value) return value;
  if (value === oldPath) return newPath;
  if (value.startsWith(oldPath + path.sep)) return newPath + value.slice(oldPath.length);
  return value;
}

/**
 * Cascade a project repoint onto its tasks: rewrite each task's `repoPath` and
 * any `targets[].path` that sits at or under the old root to the new root.
 * Keyed by `projectId` (every task carries one), so it never touches another
 * project's tasks. Idempotent: a second run with the same arguments writes nothing.
 */
export async function repointProjectTasks(
  root: string,
  projectId: string,
  oldPath: string,
  newPath: string
): Promise<void> {
  const changedScopes: StateScope[] = [];

  await mutateTasks(root, (tasks) => tasks.map((task) => {
    if (task.projectId !== projectId) return task;

    const repoPath = repointPath(task.repoPath, oldPath, newPath);
    const repoChanged = repoPath !== task.repoPath;

    let targets = task.targets;
    let targetsChanged = false;
    for (let i = 0; i < task.targets.length; i += 1) {
      const current = task.targets[i]!;
      const rewritten = repointPath(current.path, oldPath, newPath);
      if (rewritten !== current.path) {
        if (!targetsChanged) {
          targets = task.targets.slice();
          targetsChanged = true;
        }
        targets[i] = { ...current, path: rewritten! };
        }
      }

    if (!repoChanged && !targetsChanged) return task;

    changedScopes.push(...taskScopes(task.id));
    return {
      ...task,
      targets,
      ...(repoChanged ? { repoPath: repoPath! } : {}),
      updatedAt: now()
    };
  }));
  if (changedScopes.length) emitStateChange(changedScopes);
}

export async function updateTask(
  root: string,
  taskId: string,
  updater: (task: HarnessTask) => HarnessTask,
  options?: {
    scopes?: StateScope[];
    silent?: boolean;
    history?: (previous: HarnessTask, next: HarnessTask) => OperationalHistoryInput | undefined;
  }
): Promise<HarnessTask> {
  let reviewChanged = false;
  const tasks = await mutateTasks(root, async (current) => {
    const index = current.findIndex((task) => task.id === taskId);
    if (index === -1) throw new EntityNotFoundError("task", taskId);
    const previous = current[index]!;
    const next = updater(previous);
    const historyEvent = options?.history?.(previous, next);
    if (historyEvent) await queueOperationalTaskEvent(root, next, historyEvent);
    reviewChanged = reviewRequestsForTask(previous).length > 0 || reviewRequestsForTask(next).length > 0;
    await queueReviewTaskTransition(root, previous, next);
    current[index] = next;
    return current;
  });
  if (!options?.silent) {
    emitStateChange(options?.scopes ?? taskScopes(taskId));
  } else if (reviewChanged) {
    emitStateChange(["tasks"]);
  }
  return tasks.find((task) => task.id === taskId)!;
}

export async function updateTaskActivity(
  root: string,
  taskId: string,
  activity: { currentActivity?: string; lastProgressAt?: string }
): Promise<void> {
  let changed = false;
  await mutateTasks(root, (tasks) => tasks.map((task) => {
    if (task.id !== taskId) return task;
    const nextActivity = activity.currentActivity ?? task.currentActivity;
    const nextProgress = activity.lastProgressAt ?? task.lastProgressAt;
    if (nextActivity === task.currentActivity && nextProgress === task.lastProgressAt) return task;
    changed = true;
    return {
      ...task,
      ...(nextActivity !== undefined ? { currentActivity: nextActivity } : {}),
      ...(nextProgress !== undefined ? { lastProgressAt: nextProgress } : {}),
      updatedAt: now()
    };
  }));
  if (changed) emitStateChange([taskActivityScope(taskId)]);
}
