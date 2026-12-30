import { parseReviewerVerdict } from "../core/review/code-review.ts";
import type { HarnessTask, ToolId } from "../core/types.ts";
import type { WorkflowStep } from "../core/workflows/index.ts";
import { isWorkflowPlanningStep } from "../core/workflows/review-policy.ts";
import { parsePlanningOutcome } from "./planning-completion.ts";
import { parseSteeringResult } from "./steering-result.ts";

interface OutcomeInput {
  structured: boolean;
  rawReply: string;
  task: HarnessTask;
  step: WorkflowStep;
  agent: ToolId;
  reviewer: boolean;
  turnSucceeded: boolean;
  isAborted: boolean;
  verifiesRevision: boolean;
}

export interface StructuredTurnOutcome {
  replyBody: string;
  receipts: Map<string, string>;
  validForSteering: boolean;
  waitsForOperator: boolean;
  scopeChange?: string;
  stepOutcome?: ReturnType<typeof parseSteeringResult>["outcome"];
}

export function resolveSteeringOutcome(input: OutcomeInput): StructuredTurnOutcome {
  const { structured, rawReply, task, step, agent, reviewer, turnSucceeded, isAborted, verifiesRevision } = input;
  if (!structured) return {
    replyBody: rawReply, receipts: new Map(), validForSteering: false, waitsForOperator: false
  };
  const planReview = reviewer && task.workflowRun?.reviewPolicy?.reviewStepId === step.id;
  const { replyBody, receipts, outcome } = parseSteeringResult(rawReply, planReview);
  const successful = turnSucceeded && !isAborted;
  if (outcome?.kind === "scope_change") {
    return { replyBody, receipts, validForSteering: false, waitsForOperator: true, scopeChange: outcome.text };
  }
  if (isWorkflowPlanningStep(step, task.workflowRun)) {
    const plan = parsePlanningOutcome(replyBody, agent);
    return { replyBody, receipts, validForSteering: successful && plan.kind === "plan",
      waitsForOperator: plan.kind === "question" };
  }
  if (reviewer) {
    const verdict = parseReviewerVerdict(replyBody);
    return { replyBody, receipts, validForSteering: successful && verdict.decision !== "none",
      waitsForOperator: false };
  }
  return {
    replyBody, receipts,
    validForSteering: successful && (verifiesRevision || outcome?.kind === "artifact"),
    waitsForOperator: outcome?.kind === "question",
    ...(outcome ? { stepOutcome: outcome } : {})
  };
}

/** A failed lock write needs operator intervention. Repeating the turn cannot repair it. */
export function reportedGitWriteBlocker(text: string): string | undefined {
  return text.split(/\r?\n/).map((line) => line.trim()).find((line) =>
    /\b(?:fatal:|error:) [^\n]*\.lock\b[^\n]*: (?:operation not permitted|permission denied|read-only file system|file exists)\b/i.test(line) ||
    /\bgit (?:could not|cannot|can.t) (?:create|write)\b[^\n]*\.lock\b/i.test(line)
  );
}
