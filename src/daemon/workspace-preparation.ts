import { markTaskBlocked } from "../core/tasks/tasks.ts";
import type { HarnessTask } from "../core/types.ts";
import { stepModifiesRepo, type WorkflowStep } from "../core/workflows/index.ts";
import { WorktreeBaseUpdateError } from "../core/worktrees/base.ts";
import { prepareStepWorkspace, type PreparedWorkspace } from "../core/worktrees/worktrees.ts";
import type { TurnSummary } from "./types.ts";

export async function prepareTurnWorkspace(
  root: string, task: HarnessTask, step: WorkflowStep
): Promise<PreparedWorkspace | TurnSummary> {
  try {
    return await prepareStepWorkspace(task, step, { harnessRoot: root, syncBase: true });
  } catch (error) {
    if (step.kind !== "agent_turn" || !stepModifiesRepo(step)) throw error;
    const reason = error instanceof WorktreeBaseUpdateError
      ? error.message
      : `Could not prepare the task worktree. ${error instanceof Error ? error.message : String(error)}`;
    await markTaskBlocked(root, task.id, reason);
    return { runId: task.runId ?? task.id, execution: "blocked" };
  }
}
