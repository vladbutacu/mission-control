import { findImplementationStepId, stepModifiesRepo } from "./graph.ts";
import type { WorkflowDefinition } from "./types.ts";

export interface ReviewBeforePush {
  authorStepId: string;
  resolveStepId: string;
  reviewStepId: string;
  publishStepId: string;
}

/** Identify the actors and publication gate from the workflow's declared order. */
export function reviewBeforePushForWorkflow(workflow: WorkflowDefinition): ReviewBeforePush | undefined {
  const authorId = findImplementationStepId(workflow);
  const author = authorId ? workflow.steps[authorId] : undefined;
  const resolve = author?.next ? workflow.steps[author.next] : undefined;
  const review = resolve?.next ? workflow.steps[resolve.next] : undefined;
  const publishId = review?.branch?.["approved"];
  const publish = publishId ? workflow.steps[publishId] : undefined;
  const next = publish?.next;
  if (!author || !stepModifiesRepo(author) || publish?.kind !== "create_merge_request" ||
      resolve?.kind !== "resolve_conflicts" || review?.kind !== "review" || !next ||
      review.branch?.["changes_requested"] !== author.id ||
      Object.values(workflow.steps).some(step => step.id !== author.id && step.kind === "agent_turn" && stepModifiesRepo(step)) ||
      [author, publish, resolve, review].some(step => step.parallel?.length || step.join)) return undefined;
  return {
    authorStepId: author.id, resolveStepId: resolve.id, reviewStepId: review.id, publishStepId: publish.id
  };
}
