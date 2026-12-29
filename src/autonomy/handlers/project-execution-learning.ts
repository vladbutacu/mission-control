import { access } from "node:fs/promises";
import { safeRootPath } from "../../core/infra/fs.ts";
import { executionLearning } from "../../core/metrics/execution-learning.ts";
import { learningRecommendations } from "../../core/metrics/learning-recommendations.ts";
import { readExecutionEvidence } from "../../core/metrics/execution-evidence.ts";
import { isRunId } from "../../core/tasks/run-id.ts";
import { createProposal, listProposalTasks, proposalTaskToRecord } from "../../core/proposals/proposals.ts";
import { belongsToProject } from "../../core/projects/task-scope.ts";
import { listRuns } from "../../core/tasks/runs.ts";
import { listTasks } from "../../core/tasks/tasks.ts";
import type { AutonomyJobContext } from "../registry.ts";
import type { AutonomyRunResult } from "../job-types.ts";

export async function runProjectExecutionLearning(root: string, context?: AutonomyJobContext): Promise<AutonomyRunResult> {
  const project = context?.project;
  if (!project) throw new Error("Missing project context.");
  const tasks = (await listTasks(root)).filter(task => belongsToProject(task, project));
  const ids = new Set(tasks.map(task => task.id));
  const runs = (await listRuns(root, project.id)).filter(run => ids.has(run.taskId));
  const usage = new Map<string, Awaited<ReturnType<typeof readExecutionEvidence>>["usage"]>();
  const evidence = new Map<string, Awaited<ReturnType<typeof readExecutionEvidence>>["evidence"]>();
  for (const run of runs) {
    if (!isRunId(run.id)) continue;
    try {
      const result = await readExecutionEvidence(root, run.id);
      usage.set(run.id, result.usage);
      evidence.set(run.id, result.evidence);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const report = executionLearning(runs, tasks, usage, undefined, evidence);
  const recommendations = learningRecommendations(report);
  const previous = await listProposalTasks(root);
  let created = 0;
  for (const recommendation of recommendations) {
    const marker = `Evidence group: ${recommendation.fingerprint}`;
    const related = previous.filter(task => task.description.includes(marker));
    if (related.some(task => proposalTaskToRecord(task).status === "pending")) continue;
    if (related.length && recommendation.runIds.filter(id => !related.some(task => task.description.includes(id))).length < 2) continue;
    const target = safeRootPath(root, recommendation.targetPath);
    if (!await access(target).then(() => true, () => false)) continue;
    const proposal = await createProposal(root, { kind: recommendation.kind, targetPath: recommendation.targetPath,
      title: `Review ${recommendation.targetPath} from execution evidence`,
      rationale: `${recommendation.rationale}\nProject: ${project.id}\n${marker}`,
      content: recommendation.content });
    if (proposal.rationale.includes(marker)) created++;
  }
  return { jobId: "execution-learning", status: "completed", proposalsCreated: created,
    summary: `${runs.length} runs reviewed; ${created} proposal(s) created.` };
}
