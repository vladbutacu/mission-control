import { commitAttempt } from "../core/infra/commit.ts";
import { join } from "node:path";
import { readJsonFile } from "../core/infra/fs.ts";
import { getProject } from "../core/projects/registry.ts";
import { runsPathFor } from "../core/tasks/runs.ts";
import type { HarnessRun, HarnessTask } from "../core/types.ts";
import { currentProjectStore, ensureProjectStore, withEngineeringNotes, withProjectEvidence } from "../memory/project-access.ts";
import { openProjectSession } from "../mcp/project-session.ts";
import type { AgentTurnRequest, AgentTurnResult } from "./types.ts";

async function openTurn(request: AgentTurnRequest, agent: string, reviewer: boolean) {
  const { harnessRoot: root, runId, task: { projectId, id: taskId } } = request;
  if (!root || !runId || !projectId) return;

  if (!await getProject(root, projectId)) return;

  const attempt = commitAttempt();
  const autonomy = request.task.source === "autonomy" && taskId.startsWith("autonomy:");
  const matchingRun = async () => {
    // Normal task loading can acquire locks and write migrations inside a memory transaction.
    const [runs, tasks] = await Promise.all([
      readJsonFile<HarnessRun[]>(root, runsPathFor(root, projectId), []),
      readJsonFile<HarnessTask[]>(root, join(root, "data", "state", "tasks.json"), [])
    ]);
    const run = runs.find(row => row.id === runId);
    if (!run || run.status !== "running" || run.completedAt || run.projectId !== projectId ||
      run.agent !== agent || run.taskId !== taskId) return;
    if (autonomy) {
      return request.mode === "plan" && attempt && run.autonomyAttempt?.id === attempt &&
        taskId.startsWith(`autonomy:project:${projectId}:`) ? run : undefined;
    }
    const task = tasks.find(row => row.id === taskId);
    if (task?.projectId === projectId && task.runId === runId && !task.resolution && !task.upstream?.closedAt) return run;
  };

  const run = await matchingRun();
  if (!run) return;
  const readonly = reviewer || request.mode === "plan" || request.mode === "classify" ||
    !!run.reviewTargetRevision || run.routingDecision?.capability === "reviewer";
  const store = await ensureProjectStore(root, projectId);
  return openProjectSession({
    root, runId, store, readonly,
    withNotes: (operation, work) => operation === "project_evidence_search"
      ? withProjectEvidence(root, projectId, work)
      : withEngineeringNotes(root, projectId, work),
    current: async () => {
      const active = await matchingRun();
      if (!active || active.startedAt !== run.startedAt || active.stepId !== run.stepId ||
        active.reviewTargetRevision !== run.reviewTargetRevision ||
        active.routingDecision?.capability !== run.routingDecision?.capability) return;
      return currentProjectStore(root, projectId);
    }
  });
}

export async function withTurnSession(
  request: AgentTurnRequest, agent: string, reviewer: boolean,
  launch: (ticket: string | undefined) => Promise<AgentTurnResult>
) {
  // A denied or unavailable memory store must leave the other tools usable.
  const session = await openTurn(request, agent, reviewer).catch(() => undefined);
  try {
    return await launch(session?.env.HARNESS_PROJECT_SESSION);
  } finally {
    await session?.close();
  }
}

export function turnEnvironment<T extends NodeJS.ProcessEnv>(env: T, ticket?: string) {
  const result = { ...env };
  delete result["HARNESS_PROJECT_SESSION"];
  if (ticket) Object.assign(result, { HARNESS_PROJECT_SESSION: ticket });
  return result;
}
