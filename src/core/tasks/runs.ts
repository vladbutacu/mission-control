import { isDeepStrictEqual } from "node:util";
import { withAgentKitActivation } from "../plugins/agentkit-state.ts";
import { readSkill,skillRevision } from "../catalog/skills-catalog.ts";
import crypto from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import { readJsonFile, updateJsonFile } from "../infra/fs.ts";
import { emitStateChange, type StateScope } from "../infra/state-bus.ts";
import { ensureRepositoryReady } from "../bootstrap/repository.ts";
import { listProjects, projectDir } from "../projects/registry.ts";
import { EntityNotFoundError, TaskAttemptConflict } from "./errors.ts";
import { isRunId } from "./run-id.ts";
import { listTasks, readStoredTasks } from "./store.ts";
import type { HarnessRun, SkillRevision } from "../types.ts";

/**
 * Run storage is scoped per project (option #1): each project's run index lives
 * at `data/state/projects/<id>/runs.json`, while project-less daemon-maintenance
 * runs (autonomy jobs with no project) live in the harness-level
 * `data/state/runs.json`. Run artifacts and the live event stream stay flat
 * under `data/runs/<runId>/` because `runId` is globally unique.
 */
export function runsPathFor(root: string, projectId?: string): string {
  return projectId
    ? path.join(projectDir(root, projectId), "runs.json")
    : path.join(root, "data", "state", "runs.json");
}

function runDir(root: string, runId: string): string {
  return path.join(root, "data", "runs", runId);
}

function runStateScopes(taskId: string): StateScope[] {
  const scopes: StateScope[] = ["chrome", "runs", `task:${taskId}`];
  if (taskId.startsWith("autonomy:")) scopes.push("autonomy");
  return scopes;
}

/** Runs for a single bucket: a project's runs, or the maintenance bucket when `projectId` is omitted. */
export async function listRuns(root: string, projectId?: string): Promise<HarnessRun[]> {
  await ensureRepositoryReady(root);
  return readJsonFile<HarnessRun[]>(root, runsPathFor(root, projectId), []);
}

/** Every run across the maintenance bucket and all onboarded projects. */
export async function listAllRuns(root: string): Promise<HarnessRun[]> {
  return readRunBuckets(root, await listProjects(root));
}

export async function readRunBuckets(root: string, projects: { id: string }[]): Promise<HarnessRun[]> {
  const buckets = await Promise.all([
    readJsonFile<HarnessRun[]>(root, runsPathFor(root), []),
    ...projects.map((project) => readJsonFile<HarnessRun[]>(root, runsPathFor(root, project.id), []))
  ]);
  return buckets.flat();
}

export async function createRun(root: string, input: Omit<HarnessRun, "id">): Promise<HarnessRun> {
  await ensureRepositoryReady(root);
  const run: HarnessRun = { id: crypto.randomUUID(), ...input };
  const file = runsPathFor(root, run.projectId);
  const write = () => updateJsonFile<HarnessRun[]>(root, file, [], runs => [run, ...runs]);
  if (run.status === "running") await withAgentKitActivation(root, write);
  else await write();
  emitStateChange(runStateScopes(run.taskId));
  return run;
}

export async function claimRunForTask(root: string, input: Omit<HarnessRun, "id">): Promise<HarnessRun | null> {
  await ensureRepositoryReady(root);
  const run: HarnessRun = { id: crypto.randomUUID(), ...input };
  const persisted = await withAgentKitActivation(root, async () => {
    const prepared = input.preparedSkill;
    if (prepared && (prepared.source === "agentkit" || prepared.references?.length)) {
      const current = skillRevision(await readSkill(root, prepared.name));
      if (!isDeepStrictEqual(current, prepared)) {
        throw new Error("The workflow skill changed before the run started. Retry this step.");
      }
    }
    return updateJsonFile<HarnessRun[]>(root, runsPathFor(root, run.projectId), [], (runs) => {
      if (runs.some((existing) => existing.taskId === input.taskId && existing.status === "running")) return runs;
      return [run, ...runs];
    });
  });
  const claimed = persisted.find((existing) => existing.id === run.id) ?? null;
  if (claimed) {
    emitStateChange(runStateScopes(claimed.taskId));
  }
  return claimed;
}

export async function updateRun(root: string, runId: string, updates: Partial<HarnessRun>, expectedStatus?: HarnessRun["status"]): Promise<HarnessRun> {
  const located = (await listAllRuns(root)).find((run) => run.id === runId);
  if (!located) {
    throw new EntityNotFoundError("run", runId);
  }
  const defined = Object.fromEntries(
    Object.entries(updates).filter(([, value]) => value !== undefined)
  ) as Partial<HarnessRun>;
  let updated: HarnessRun = located;
  await updateJsonFile<HarnessRun[]>(root, runsPathFor(root, located.projectId), [], (runs) => {
    const index = runs.findIndex((run) => run.id === runId);
    if (expectedStatus && runs[index]?.status !== expectedStatus) throw new TaskAttemptConflict();
    if (index === -1) return runs;
    updated = { ...runs[index]!, ...defined };
    const next = [...runs];
    next[index] = updated;
    return next;
  });
  emitStateChange(runStateScopes(updated.taskId));
  return updated;
}

/** Record each distinct read once, including concurrent reads in the same project run. */
export async function recordSkillRead(root: string, runId: string, projectId: string | undefined, revision: SkillRevision): Promise<void> {
  if (!isRunId(runId)) return;
  const file = runsPathFor(root, projectId);
  const existing = (await readJsonFile<HarnessRun[]>(root, file, [])).find(run => run.id === runId);
  if (!existing) return;
  await updateJsonFile<HarnessRun[]>(root, file, [], runs => runs.map(run => {
    if (run.id !== runId) return run;
    const seen = run.readSkills ?? [];
    if (seen.some(skill => skill.name === revision.name && skill.source === revision.source &&
      skill.bodySha256 === revision.bodySha256 && skill.version === revision.version && JSON.stringify(skill.references) === JSON.stringify(revision.references))) return run;
    return { ...run, readSkills: [...seen, revision] };
  }));
}

/** Remove finished (non-running) runs from one bucket and delete their flat artifact dirs. */
export async function cleanRuns(root: string, projectId?: string): Promise<{ deleted: number }> {
  const activeAttempts = new Set((await listTasks(root)).flatMap((task) => {
    const attempt = task.activeSteeringAttempt;
    return attempt && attempt.phase !== "finished" ? [attempt.runId] : [];
  }));
  let deleted: HarnessRun[] = [];
  await updateJsonFile<HarnessRun[]>(root, runsPathFor(root, projectId), [], async (runs) => {
    const tasks = await readStoredTasks(root);
    for (const task of tasks) {
      for (const [id, usage] of Object.entries(task.executionBudget?.runs ?? {})) {
        if (!usage.billed) activeAttempts.add(id);
      }
    }
    const keep = (run: HarnessRun) => run.status === "running" || activeAttempts.has(run.id);
    deleted = runs.filter((run) => !keep(run));
    return runs.filter(keep);
  });
  emitStateChange(["chrome", "runs"]);
  await Promise.all(
    deleted.filter((run) => isRunId(run.id)).map((run) => rm(runDir(root, run.id), { recursive: true, force: true }))
  );
  return { deleted: deleted.length };
}
