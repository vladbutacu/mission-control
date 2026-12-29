import { parseAssessment } from "../agents/assessment.ts";
import crypto from "node:crypto";
import { captureProjectContextFromTask } from "../../memory/auto-capture.ts";
import { requireAttachments } from "../attachments/store.ts";
import { spreadDefined } from "../infra/record.ts";
import { extractTargets, homeRootForHarness } from "../paths/targets.ts";
import { loadHarnessSettings } from "../settings.ts";
import type { CreateTaskInput, HarnessTask } from "../types.ts";
import { DEFAULT_WORKFLOW_ID, loadWorkflow } from "../workflows/index.ts";
import { isWorkflowPlanningStep, parseReviewPreference, parseReviewRecommendation, resolveReviewPolicy } from "../workflows/review-policy.ts";
import { createWorkflowRun, getCurrentStep, markStepApproved } from "../workflows/run.ts";
import { loadWorkflowForNewTask } from "../workflows/cache.ts";
import { resolveTargetsForGitWorkflow } from "./repo-binding.ts";
import { insertTask, insertTaskOnce } from "./store.ts";

export async function createTask(root: string, input: CreateTaskInput, options?: { exactWorkflow?: boolean; reservedId?: string; skipCapture?: boolean }): Promise<HarnessTask> {
  const timestamp = new Date().toISOString();
  const workflowId = input.workflowId?.trim() || DEFAULT_WORKFLOW_ID;
  const load = options?.exactWorkflow ? loadWorkflow : loadWorkflowForNewTask;
  const [workflow, settings] = await Promise.all([load(root, workflowId), loadHarnessSettings(root)]);
  const assessment = parseAssessment(input.assessment);
  const recommendation = parseReviewRecommendation(input.reviewRecommendation);
  const homeRoot = homeRootForHarness(root);
  const extractedTargets = await extractTargets(`${input.title}\n${input.description}`, {
    ...(homeRoot !== undefined ? { homeRoot } : {})
  });
  const resolvedTargets = await resolveTargetsForGitWorkflow(root, workflow, extractedTargets);
  const workflowRun = createWorkflowRun(workflow);
  if (input.comparisonFingerprint) {
    workflowRun.stepApprovals[workflow.initial] = { stepId: workflow.initial, status: "pending" };
  }
  workflowRun.executionPolicy = {
    version: 1,
    reviewPreference: parseReviewPreference(input.reviewPreference) ?? "auto",
    ...(recommendation ? { recommendation } : {})
  };
  const reviewPolicy = resolveReviewPolicy(workflow, workflowRun.executionPolicy);
  if (reviewPolicy) workflowRun.reviewPolicy = reviewPolicy;
  const firstStep = getCurrentStep(workflow, workflowRun);
  const startPlanning = Boolean(input.upstream && isWorkflowPlanningStep(firstStep, workflowRun));
  const attachments = input.attachmentIds?.length
    ? await requireAttachments(root, input.attachmentIds)
    : [];
  const task: HarnessTask = {
    id: options?.reservedId ?? crypto.randomUUID(),
    ...(assessment ? { assessment } : {}),
    title: input.title.trim(),
    description: input.description.trim(),
    agent: settings.defaultAgent,
    source: input.source,
    ...(input.upstream ? { upstream: input.upstream } : {}),
    links: input.links ?? [],
    targets: input.targets ?? resolvedTargets,
    messages: [],
    ...(attachments.length ? { attachments } : {}),
    workflowRun: startPlanning ? markStepApproved(workflowRun, firstStep.id) : workflowRun,
    ...(startPlanning ? { approvedAt: timestamp } : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
    ...spreadDefined({ comparisonPlanningSkill: input.comparisonPlanningSkill, comparisonFingerprint: input.comparisonFingerprint, projectId: input.projectId, repoPath: input.repoPath }),
    ...(input.effort !== undefined ? { effort: input.effort } : {})
  };
  if (!task.title || !task.description) throw new Error("Task title and description are required.");
  const result = options?.reservedId ? await insertTaskOnce(root, task) :
    (await insertTask(root, task), { task, inserted: true });
  if (result.inserted && !options?.skipCapture) void captureProjectContextFromTask(root, result.task).catch(() => {});
  return result.task;
}
