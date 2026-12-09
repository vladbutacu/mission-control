import { asRecord } from "../infra/record.ts";
import type { ToolId, EffortLevel } from "../types.ts";
import { stepModifiesRepo } from "./graph.ts";
import {
  VALID_APPROVALS,
  VALID_EFFORT_LEVELS,
  VALID_KINDS,
  VALID_REVIEW_PROFILE_IDS,
  type ReviewProfileId,
  type WorkflowDefinition,
  type WorkflowStep,
  type WorkflowStepApproval,
  type WorkflowStepAgent,
  type WorkflowStepKind
} from "./types.ts";

const WORKFLOW_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validateWorkflowId(id: string): string {
  if (!WORKFLOW_ID_PATTERN.test(id)) {
    throw new Error("Workflow id must contain lowercase letters, numbers, and single hyphens only.");
  }
  return id;
}

function parseEffortLevel(value: unknown, label: string): EffortLevel | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const effort = typeof value === "string" ? value.trim() : "";
  if (!effort) return undefined;
  if (!VALID_EFFORT_LEVELS.has(effort as EffortLevel)) {
    throw new Error(`${label} has invalid effort "${String(value)}".`);
  }
  return effort as EffortLevel;
}

function parsePlanReview(raw: unknown, steps: Record<string, WorkflowStep>): WorkflowDefinition["planReview"] {
  if (raw === undefined) return undefined;
  const record = asRecord(raw, "Workflow plan_review")!;
  const planning = steps[String(record["planning_step"] ?? "")];
  const gate = steps[String(record["gate_step"] ?? "")];
  const implementation = steps[String(record["implementation_step"] ?? "")];
  const reviewId = record["review_step"];
  const review = typeof reviewId === "string" ? steps[reviewId] : undefined;
  if (!planning || !gate || !implementation || planning.agent === "none" ||
      (planning.kind !== "conversation" && (planning.kind !== "agent_turn" || stepModifiesRepo(planning))) ||
      planning.next !== (review?.id ?? gate.id) || planning.parallel || planning.branch || planning.join ||
      (reviewId !== undefined && (!review || review.kind !== "review" || review.agent !== "reviewer" ||
        stepModifiesRepo(review) || review.approval !== "none" || review.next !== gate.id ||
        review.branch || review.parallel || review.join || gate.approval !== "required")) ||
      gate.approval === "none" || gate.kind !== "agent_turn" ||
      implementation.kind !== "agent_turn" || implementation.agent === "none" ||
      (gate.id !== implementation.id && (gate.agent !== "none" || gate.next !== implementation.id ||
        gate.parallel || gate.branch || gate.join))) {
    throw new Error("plan_review must connect a read-only planning step through an approval gate to its assigned work step.");
  }
  return {
    planningStepId: planning.id, gateStepId: gate.id, implementationStepId: implementation.id,
    ...(review ? { reviewStepId: review.id } : {})
  };
}

export function validateWorkflow(raw: unknown): WorkflowDefinition {
  const doc = asRecord(raw, "Workflow document")!;
  const id = typeof doc["id"] === "string" ? doc["id"].trim() : "";
  const name = typeof doc["name"] === "string" ? doc["name"].trim() : id;
  const initial = typeof doc["initial"] === "string" ? doc["initial"].trim() : "";
  if (!id) throw new Error("Workflow id is required.");
  validateWorkflowId(id);
  const supersedes = doc["supersedes"];
  if (supersedes !== undefined) {
    if (typeof supersedes !== "string" || supersedes === id) throw new Error("supersedes must identify a previous workflow.");
    validateWorkflowId(supersedes);
  }
  if (!initial) throw new Error("Workflow initial step is required.");

  const stepsRaw = asRecord(doc["steps"], "Workflow steps")!;
  const steps: Record<string, WorkflowStep> = {};
  for (const [stepId, stepValue] of Object.entries(stepsRaw)) {
    const step = asRecord(stepValue, `Workflow step ${stepId}`)!;
    const kind = typeof step["kind"] === "string" ? (step["kind"].trim() as WorkflowStepKind) : "agent_turn";
    if (!VALID_KINDS.has(kind)) {
      throw new Error(`Workflow step "${stepId}" has invalid kind "${String(step["kind"])}".`);
    }
    const agent =
      typeof step["agent"] === "string"
        ? (step["agent"].trim() as WorkflowStepAgent)
        : kind === "terminal"
          ? "none"
          : "author";
    if (!agent) {
      throw new Error(`Workflow step "${stepId}" has invalid agent "${String(step["agent"])}".`);
    }
    const approval =
      typeof step["approval"] === "string" ? (step["approval"].trim() as WorkflowStepApproval) : "none";
    if (!VALID_APPROVALS.has(approval)) {
      throw new Error(`Workflow step "${stepId}" has invalid approval "${String(step["approval"])}".`);
    }
    const approvalFallback = step["approval_fallback"];
    if (approvalFallback !== undefined && (approval !== "discretionary" ||
      (approvalFallback !== "required" && approvalFallback !== "none"))) {
      throw new Error(`Workflow step "${stepId}" can set approval_fallback to required or none for discretionary approval.`);
    }
    const skill = typeof step["skill"] === "string" ? step["skill"].trim() || undefined : undefined;
    const objective = typeof step["objective"] === "string" ? step["objective"].trim() || undefined : undefined;
    const requiredArtifact =
      typeof step["required_artifact"] === "string"
        ? step["required_artifact"].trim() || undefined
        : undefined;
    let allowedActions: string[] | undefined;
    if (step["allowed_actions"] !== undefined) {
      if (!Array.isArray(step["allowed_actions"])) {
        throw new Error(`Workflow step "${stepId}" allowed_actions must be an array.`);
      }
      allowedActions = [];
      for (const value of step["allowed_actions"]) {
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(`Workflow step "${stepId}" allowed_actions entries must be non-empty strings.`);
        }
        allowedActions.push(value.trim());
      }
      if (allowedActions.length === 0) allowedActions = undefined;
    }
    const checkEvidence = step["review_check_evidence"];
    if (checkEvidence !== undefined && (kind !== "review" || checkEvidence !== "recorded")) {
      throw new Error(`Step "${stepId}" can use review_check_evidence: recorded only on a review step.`);
    }
    const entryContext =
      typeof step["entry_context"] === "string" ? step["entry_context"].trim() || undefined : undefined;
    const exitCriteria =
      typeof step["exit_criteria"] === "string" ? step["exit_criteria"].trim() || undefined : undefined;
    const riskClass = typeof step["risk_class"] === "string" ? step["risk_class"].trim() || undefined : undefined;
    const downstreamConsumer =
      typeof step["downstream_consumer"] === "string"
        ? step["downstream_consumer"].trim() || undefined
        : undefined;
    let extensions: string[] | undefined;
    if (step["extensions"] !== undefined) {
      if (!Array.isArray(step["extensions"])) {
        throw new Error(`Workflow step "${stepId}" extensions must be an array.`);
      }
      extensions = [];
      for (const value of step["extensions"]) {
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(`Workflow step "${stepId}" extension entries must be non-empty strings.`);
        }
        extensions.push(value.trim());
      }
      if (extensions.length === 0) extensions = undefined;
    }
    const modifiesRepo =
      step["modifies_repo"] === true ? true : step["modifies_repo"] === false ? false : undefined;
    const effort = parseEffortLevel(step["effort"], `Workflow step "${stepId}"`);
    const minimumReasoningClassRaw = step["minimum_reasoning_class"];
    if (minimumReasoningClassRaw !== undefined && minimumReasoningClassRaw !== "standard" && minimumReasoningClassRaw !== "advanced") {
      throw new Error(`Workflow step "${stepId}" minimum_reasoning_class must be standard or advanced.`);
    }
    const mergeRequestTitle =
      typeof step["merge_request_title"] === "string" ? step["merge_request_title"].trim() || undefined : undefined;
    const mergeRequestDescription =
      typeof step["merge_request_description"] === "string"
        ? step["merge_request_description"].trim() || undefined
        : undefined;
    const reviewProfileRaw =
      typeof step["review_profile"] === "string" ? step["review_profile"].trim() : undefined;
    if (reviewProfileRaw && !VALID_REVIEW_PROFILE_IDS.has(reviewProfileRaw as ReviewProfileId)) {
      throw new Error(`Workflow step "${stepId}" has invalid review_profile "${reviewProfileRaw}".`);
    }
    const reviewProfile = reviewProfileRaw as ReviewProfileId | undefined;
    const reviewerIndependence =
      step["reviewer_independence"] === true
        ? true
        : step["reviewer_independence"] === false
          ? false
          : undefined;
    const next = typeof step["next"] === "string" ? step["next"].trim() || undefined : undefined;
    let parallel: string[] | undefined;
    if (step["parallel"] !== undefined) {
      if (!Array.isArray(step["parallel"]) || step["parallel"].length === 0) {
        throw new Error(`Workflow step "${stepId}" parallel must be a non-empty array.`);
      }
      parallel = [];
      for (const value of step["parallel"]) {
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(`Workflow step "${stepId}" parallel entries must be non-empty strings.`);
        }
        parallel.push(value.trim());
      }
    }
    const join = typeof step["join"] === "string" ? step["join"].trim() || undefined : undefined;
    const joinPolicyRaw = typeof step["join_policy"] === "string" ? step["join_policy"].trim() : undefined;
    const joinPolicy =
      joinPolicyRaw === "all" || joinPolicyRaw === "any"
        ? joinPolicyRaw
        : typeof step["joinPolicy"] === "string" && (step["joinPolicy"] === "all" || step["joinPolicy"] === "any")
          ? step["joinPolicy"]
          : undefined;
    let branch: Record<string, string> | undefined;
    if (step["branch"] !== undefined) {
      branch = {};
      const branchRaw = asRecord(step["branch"], `Workflow step ${stepId}.branch`)!;
      for (const [key, value] of Object.entries(branchRaw)) {
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(`Workflow step "${stepId}" branch "${key}" must be a non-empty string.`);
        }
        branch[key] = value.trim();
      }
    }
    if (kind === "terminal" && (next || branch)) {
      throw new Error(`Workflow step "${stepId}" is terminal and must not define next or branch.`);
    }
    if (kind !== "terminal" && !next && !branch && !parallel) {
      throw new Error(`Workflow step "${stepId}" requires next, branch, or parallel.`);
    }
    if (parallel && (next || join)) {
      throw new Error(`Workflow step "${stepId}" cannot define parallel with next or join.`);
    }
    steps[stepId] = {
      id: stepId,
      kind,
      agent,
      approval,
      ...(approvalFallback !== undefined ? { approvalFallback } : {}),
      ...(skill !== undefined ? { skill } : {}),
      ...(objective !== undefined ? { objective } : {}),
      ...(requiredArtifact !== undefined ? { requiredArtifact } : {}),
      ...(allowedActions !== undefined ? { allowedActions } : {}),
      ...(checkEvidence === "recorded" ? { reviewCheckEvidence: checkEvidence } : {}),
      ...(entryContext !== undefined ? { entryContext } : {}),
      ...(exitCriteria !== undefined ? { exitCriteria } : {}),
      ...(riskClass !== undefined ? { riskClass } : {}),
      ...(downstreamConsumer !== undefined ? { downstreamConsumer } : {}),
      ...(extensions !== undefined ? { extensions } : {}),
      ...(modifiesRepo !== undefined ? { modifiesRepo } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(minimumReasoningClassRaw ? { minimumReasoningClass: minimumReasoningClassRaw } : {}),
      ...(mergeRequestTitle ? { mergeRequestTitle } : {}),
      ...(mergeRequestDescription ? { mergeRequestDescription } : {}),
      ...(reviewProfile !== undefined ? { reviewProfile } : {}),
      ...(reviewerIndependence !== undefined ? { reviewerIndependence } : {}),
      ...(next !== undefined ? { next } : {}),
      ...(parallel !== undefined ? { parallel } : {}),
      ...(join !== undefined ? { join } : {}),
      ...(joinPolicy !== undefined ? { joinPolicy } : {}),
      ...(branch !== undefined ? { branch } : {})
    };
  }

  if (!steps[initial]) {
    throw new Error(`Workflow initial step "${initial}" is not defined in steps.`);
  }

  for (const [stepId, step] of Object.entries(steps)) {
    if (step.next && !steps[step.next]) {
      throw new Error(`Workflow step "${stepId}" references unknown next step "${step.next}".`);
    }
    if (step.branch) {
      for (const [event, target] of Object.entries(step.branch)) {
        if (!steps[target]) {
          throw new Error(`Workflow step "${stepId}" branch "${event}" references unknown step "${target}".`);
        }
      }
    }
    if (step.parallel) {
      for (const target of step.parallel) {
        if (!steps[target]) {
          throw new Error(`Workflow step "${stepId}" parallel references unknown step "${target}".`);
        }
      }
    }
    if (step.join && !steps[step.join]) {
      throw new Error(`Workflow step "${stepId}" references unknown join step "${step.join}".`);
    }
  }

  const defaultsRaw =
    doc["defaults"] && typeof doc["defaults"] === "object"
      ? asRecord(doc["defaults"], "Workflow defaults")!
      : {};
  const agentsRaw =
    defaultsRaw["agents"] && typeof defaultsRaw["agents"] === "object"
      ? asRecord(defaultsRaw["agents"], "Workflow defaults.agents")!
      : {};
  const authorDefault = agentsRaw["author"] === undefined
    ? "auto"
    : typeof agentsRaw["author"] === "string"
      ? agentsRaw["author"].trim()
      : "";
  const reviewerDefault = agentsRaw["reviewer"] === undefined
    ? "auto"
    : typeof agentsRaw["reviewer"] === "string"
      ? agentsRaw["reviewer"].trim()
      : "";
  if (!authorDefault) {
    throw new Error(`Workflow defaults.agents.author has invalid agent "${authorDefault}".`);
  }
  if (!reviewerDefault) {
    throw new Error(`Workflow defaults.agents.reviewer has invalid agent "${reviewerDefault}".`);
  }

  const defaultEffort = parseEffortLevel(defaultsRaw["effort"], "Workflow defaults.effort");
  const planReview = parsePlanReview(doc["plan_review"], steps);

  return {
    id,
    name,
    ...(typeof supersedes === "string" ? { supersedes } : {}),
    initial,
    defaults: {
      author: authorDefault as ToolId,
      reviewer: reviewerDefault as ToolId,
      ...(defaultEffort ? { effort: defaultEffort } : {})
    },
    steps,
    ...(planReview ? { planReview } : {})
  };
}
