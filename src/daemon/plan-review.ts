import { tryJson } from "../core/agents/output-utils.ts";
import { withAttachmentReferences } from "../core/attachments/store.ts";
import { asRecord } from "../core/infra/record.ts";
import { taskMessagesScope, taskScopes } from "../core/infra/state-bus.ts";
import { formatReviewRemediation, verdictFromParsedJson } from "../core/review/code-review.ts";
import { reopenPlan } from "../core/tasks/plan-decisions.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { markTaskPaused, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessTask } from "../core/types.ts";
import { reviewPlanArtifact, type PlanArtifact } from "../core/workflows/review-policy.ts";
import { advanceWorkflowStep } from "../core/workflows/run.ts";
import type { WorkflowDefinition } from "../core/workflows/types.ts";
import { applySteeringReceipts } from "../runtime/steering.ts";
import { withPendingPlanDecision } from "./planning-completion.ts";
import type { TurnSummary } from "./types.ts";

export function buildPlanReviewerPrompt(root: string, task: HarnessTask, plan: PlanArtifact): string {
  const feedback = task.messages
    .filter((message) => message.author === "operator")
    .map((message) => withAttachmentReferences(message.body, root, message.attachments));
  return [
    "Review the proposed implementation plan for the original request. Inspect the repository and cited evidence as needed. Work read-only.",
    "Check scope, material assumptions, acceptance criteria, and whether the verification would catch the reported problem.",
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
    const reviewed = {
      ...run,
      planReviews: [...(run.planReviews ?? []), { version, runId, verdict: verdict.decision, findings }]
    };
    if (verdict.decision === "approved") {
      const advanced = advanceWorkflowStep(workflow, reviewed).run;
      return { ...accepted, workflowRun: withPendingPlanDecision(advanced, version, completedAt) };
    }
    if (run.planReviewRevisions) {
      return { ...accepted, workflowRun: reviewed, completedAt, blockedReason: `Plan review still requests changes.\n\n${findings}` };
    }
    const reopened = reopenPlan(accepted, reviewed, policy.planningStepId, findings, "system");
    return { ...reopened, workflowRun: { ...reopened.workflowRun, planReviewRevisions: 1 } };
  }, { scopes: [...taskScopes(task.id), taskMessagesScope(task.id)] });
  return { runId, execution: deriveExecution(updated) };
}
