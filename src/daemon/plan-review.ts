import { createHash } from "node:crypto";
import { tryJson } from "../core/agents/output-utils.ts";
import { withAttachmentReferences } from "../core/attachments/store.ts";
import { asRecord } from "../core/infra/record.ts";
import { taskMessagesScope, taskScopes } from "../core/infra/state-bus.ts";
import { formatReviewFinding, formatReviewRemediation, verdictFromParsedJson } from "../core/review/code-review.ts";
import { omitTaskKeys } from "../core/tasks/execution-state.ts";
import { reopenPlan } from "../core/tasks/plan-decisions.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { markTaskPaused, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessTask, WorkflowRun } from "../core/types.ts";
import { reviewPlanArtifact, type PlanArtifact } from "../core/workflows/review-policy.ts";
import { advanceWorkflowStep } from "../core/workflows/run.ts";
import type { WorkflowDefinition } from "../core/workflows/types.ts";
import { applySteeringReceipts } from "../runtime/steering.ts";
import { withPendingPlanDecision } from "./planning-completion.ts";
import type { TurnSummary } from "./types.ts";

export function buildPlanReviewerPrompt(root: string, task: HarnessTask, plan: PlanArtifact): string {
  const previous = task.workflowRun?.planReviews?.at(-1);
  const feedback = task.messages
    .filter((message) => message.author === "operator")
    .map((message) => withAttachmentReferences(message.body, root, message.attachments));
  return [
    "Review the proposed implementation plan for the original request. Inspect the repository and cited evidence as needed. Work read-only.",
    "Check scope, material assumptions, acceptance criteria, and whether the verification would catch the reported problem.",
    "Report all material blockers together. Check prior findings against the revision. Keep unresolved findings verbatim. Request new changes only for concrete risks to the original acceptance criteria, not optional improvements.",
    ...(previous?.verdict === "changes_requested" && previous.version < plan.version
      ? [`## Previous review findings\n\n${previous.findings}`] : []),
    'Return only a JSON object with decision "approve" or "request_changes", a non-empty summary, and a comments array. For approval, use an empty comments array. State what the planner must revise when requesting changes.',
    `## Original request\n\n${task.title}\n\n${withAttachmentReferences(task.description, root, task.attachments)}`,
    ...(feedback.length ? [`## Operator feedback\n\n${feedback.join("\n\n")}`] : []),
    `## Plan version ${plan.version}\n\n${plan.content}`,
    ...(plan.references.length ? [`## Plan references\n\n${plan.references.map((reference) => "- " + reference).join("\n")}`] : [])
  ].join("\n\n");
}

function readPlanVerdict(reply: string) {
  const body = reply.trim();
  const json = body.match(/^```json\s*([\s\S]*?)```$/i)?.[1] ?? body;
  const verdict = asRecord(tryJson(json), "Plan review verdict", { orNull: true });
  if (!verdict || typeof verdict["summary"] !== "string" || !verdict["summary"].trim() ||
      !Array.isArray(verdict["comments"]) ||
      (verdict["decision"] !== "request_changes" &&
        (verdict["decision"] !== "approve" || verdict["comments"].length))) return undefined;
  const parsed = verdictFromParsedJson(verdict);
  return parsed.comments.length === verdict["comments"].length ? parsed : undefined;
}

export function formatPlanReviewMessage(reply: string): string {
  const verdict = readPlanVerdict(reply);
  if (!verdict || verdict.decision === "none") return reply;
  return verdict.decision === "approved" ? verdict.summary : formatReviewRemediation(verdict, "");
}

interface PlanReviewCompletion {
  root: string;
  task: HarnessTask;
  workflow: WorkflowDefinition;
  stepId: string;
  runId: string;
  version: number;
  replyBody: string;
  turnSucceeded: boolean;
  isAborted: boolean;
  blockedReason?: string;
  baseUpdates: Partial<HarnessTask>;
  receipts: Map<string, string>;
  completedAt: string;
}

function normalized(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function revisionQuestion(run: WorkflowRun, findingsKey: string): string | undefined {
  if (!run.planReviewRevisions) return;
  const previous = run.planReviews?.slice(-run.planReviewRevisions) ?? [];
  const rejected = new Set(previous.map(review => review.version));
  const draft = normalized(reviewPlanArtifact(run)!.content);
  const samePlan = run.planArtifacts?.some(plan => rejected.has(plan.version) && normalized(plan.content) === draft);
  if (!samePlan && !previous.some(review => review.findingsKey === findingsKey)) return;
  const reason = samePlan ? "The planner repeated a rejected plan." : "The reviewer repeated the same findings.";
  return reason + " What should the planner change to resolve the review?";
}

export async function completePlanReview(context: PlanReviewCompletion): Promise<TurnSummary> {
  const { root, task, workflow, stepId, runId, version, replyBody, turnSucceeded, isAborted,
    blockedReason, baseUpdates, completedAt, receipts } = context;
  if (isAborted) {
    const paused = await markTaskPaused(root, task.id, { ...baseUpdates, blockedReason: blockedReason ?? "Stopped by operator" });
    return { runId, execution: deriveExecution(paused) };
  }

  const verdict = readPlanVerdict(replyBody);
  const updated = await updateTask(root, task.id, (current) => {
    const run = current.workflowRun;
    const policy = run?.reviewPolicy;
    if (!run || !policy || current.runId !== runId || current.resolution || current.pausedAt ||
        run.currentStepId !== stepId || policy.reviewStepId !== stepId ||
        policy.revision !== task.workflowRun?.reviewPolicy?.revision ||
        reviewPlanArtifact(run)?.version !== version ||
        run.planReviews?.some((review) => review.runId === runId)) return current;

    const { currentActivity: _activity, blockedReason: _blocked, completedAt: _completed, ...rest } = current;
    const next = { ...rest, ...baseUpdates };
    if (!turnSucceeded) {
      return { ...next, completedAt, blockedReason: blockedReason ?? "The plan reviewer failed." };
    }
    if (!verdict || verdict.decision === "none") {
      return { ...next, completedAt, blockedReason: "Plan review did not return a valid verdict." };
    }
    const accepted = applySteeringReceipts(next, runId, receipts);
    const findings = verdict.decision === "approved" ? verdict.summary : formatReviewRemediation(verdict, "");
    const issues = verdict.comments.length ? verdict.comments.map(formatReviewFinding) : [verdict.summary];
    const findingsKey = createHash("sha256").update(JSON.stringify(issues.map(normalized).sort())).digest("hex");
    const reviewed = {
      ...run,
      planReviews: [...(run.planReviews ?? []), { version, runId, verdict: verdict.decision, findings, findingsKey }]
    };
    if (verdict.decision === "approved") {
      const advanced = advanceWorkflowStep(workflow, reviewed).run;
      return { ...accepted, workflowRun: withPendingPlanDecision(advanced, version, completedAt) };
    }
    const question = revisionQuestion(run, findingsKey);
    const reopened = reopenPlan(accepted, reviewed, policy.planningStepId, question ? findings + "\n\n" + question : findings, "system");
    return { ...reopened, workflowRun: {
      ...reopened.workflowRun,
      ...(question ? { planQuestion: question } : { planReviewRevisions: (run.planReviewRevisions ?? 0) + 1 })
    } };
  }, { scopes: [...taskScopes(task.id), taskMessagesScope(task.id)] });
  return { runId, execution: deriveExecution(updated) };
}

export async function retryRejectedPlan(root: string, task: HarnessTask, attempts: number) {
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const review = run?.planReviews?.at(-1);
  if (!task.blockedReason || !run || !policy || run.currentStepId !== policy.reviewStepId ||
      review?.verdict !== "changes_requested" || review.runId !== task.runId ||
      review.version !== reviewPlanArtifact(run)?.version) return undefined;

  let reopened = false;
  await updateTask(root, task.id, (current) => {
    const active = current.workflowRun;
    if (!active || current.runId !== review.runId || current.blockedReason !== task.blockedReason ||
        current.resolution || current.upstream?.closedAt || current.pausedAt !== task.pausedAt ||
        current.interruptedAt !== task.interruptedAt ||
        active.currentStepId !== policy.reviewStepId || active.reviewPolicy?.revision !== policy.revision ||
        active.planReviews?.at(-1)?.runId !== review.runId || reviewPlanArtifact(active)?.version !== review.version) return current;
    reopened = true;
    return {
      ...reopenPlan(omitTaskKeys(current, ["pausedAt", "interruptedAt"]), active, policy.planningStepId, review.findings, "system"),
      resumeAttempts: attempts, resumeAttemptsStepId: run.currentStepId
    };
  }, { scopes: [...taskScopes(task.id), taskMessagesScope(task.id)] });
  return reopened;
}
