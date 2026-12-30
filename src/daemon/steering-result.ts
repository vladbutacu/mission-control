import { redactSecrets } from "../core/inventory/redact.ts";
import path from "node:path";
import { readTextFile } from "../core/infra/fs.ts";
import { asRecord } from "../core/infra/record.ts";
import { withAttachmentReferences } from "../core/attachments/store.ts";
import type { HarnessTask, WorkflowRun } from "../core/types.ts";
import { stepModifiesRepo } from "../core/workflows/graph.ts";
import { isWorkflowPlanningStep, reviewPlanArtifact } from "../core/workflows/review-policy.ts";
import { formatSteeringCommands, steeringCommandsForStep } from "../runtime/steering.ts";
import type { RunTurnInternal } from "./types.ts";

function jsonObject(value: string): Record<string, unknown> | null {
  const json = value.match(/^\s*```json\s*([\s\S]*?)```\s*$/i)?.[1] ?? value;
  try {
    return asRecord(JSON.parse(json), "result", { orNull: true });
  } catch {
    return null;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

type StepOutcome =
  | { kind: "submit"; files: string[]; content: string; verifiedChecks?: string[] }
  | { kind: "verification_deferred"; checks: string[] }
  | { kind: "artifact"; content: string }
  | { kind: "no_change"; reason: string; evidence: string[] }
  | { kind: "continue" | "scope_change" | "question" | "failure" | "interrupted"; text: string };

export function parseSteeringResult(reply: string, planReview = false): {
  replyBody: string;
  receipts: Map<string, string>;
  outcome?: StepOutcome;
} {
  const tag = /<steering_receipts>\s*([\s\S]*?)\s*<\/steering_receipts>/gi;
  const replyBody = planReview ? reply.trim() : reply.replace(tag, "").trim();
  const response = jsonObject(replyBody);
  const receipts = new Map<string, string>();
  const conflicted = new Set<string>();
  const batches: unknown[] = [response?.["steeringReceipts"]];
  for (const match of planReview ? [] : reply.matchAll(tag)) {
    try { batches.push(JSON.parse(match[1]!)); } catch { /* Missing receipts are reconciled by a follow-up. */ }
  }
  for (const batch of batches) {
    if (!Array.isArray(batch)) continue;
    for (const input of batch) {
      const row = asRecord(input, "receipt", { orNull: true });
      const id = text(row?.["id"]);
      const evidence = text(row?.["evidence"]);
      if (!id || !evidence || evidence.length > 2000 || conflicted.has(id)) continue;
      const previous = receipts.get(id);
      if (previous !== undefined && previous !== evidence) {
        receipts.delete(id);
        conflicted.add(id);
      } else {
        receipts.set(id, evidence);
      }
    }
  }

  if (planReview) return { replyBody, receipts };
  const kind = response?.["outcome"];
  const content = text(response?.["content"]);
  const detail = text(response?.["text"]);
  const reason = text(response?.["reason"]);
  const evidence = response?.["evidence"];
  if (kind === "no_change" && reason && Array.isArray(evidence) && evidence.length > 0 &&
      evidence.every((item) => typeof item === "string" && item.trim())) {
    const lines = evidence.map((item: string) => item.trim());
    return {
      replyBody: [reason, ...lines.map((item) => `- ${item}`)].join("\n"),
      receipts, outcome: { kind, reason, evidence: lines }
    };
  }
  if (kind === "verification_deferred") {
    const checks = response?.["checks"];
    if (Array.isArray(checks) && checks.length && checks.every(item => {
      const row = asRecord(item, "check", { orNull: true });
      return !!text(row?.["name"]) && row?.["status"] === "timed_out";
    })) {
      const names = checks.map(item => text(item.name)!);
      if (names.some(name => name.length > 512 || !/^[a-z0-9_./:@ -]+$/i.test(name) ||
          /(?:token|secret|password|api[-_]key|--header| -H )/i.test(name) || redactSecrets(name) !== name)) {
        const message = "Deferred verification requires a simple command without credentials.";
        return { replyBody: message, receipts, outcome: { kind: "failure", text: message } };
      }
      return { replyBody: "Verification timed out: " + names.join(", "), receipts, outcome: { kind, checks: names } };
    }
    return { replyBody: "Only timed-out checks can be deferred.", receipts };
  }
  if (kind === "submit") {
    const files = response?.["files"];
    if (!content || !Array.isArray(files) || !files.every((file) => typeof file === "string" && file.length)) {
      const message = "Submission requires a summary and a list of changed files.";
      return { replyBody: message, receipts, outcome: { kind: "failure", text: message } };
    }
    const verified = response?.["verifiedChecks"];
    const verifiedChecks = Array.isArray(verified) && verified.every(item => typeof item === "string" && item.trim())
      ? verified.map((item: string) => item.trim()) : undefined;
    return { replyBody: content, receipts, outcome: { kind, files, content, ...(verifiedChecks ? { verifiedChecks } : {}) } };
  }
  if (kind === "artifact" && content) return { replyBody: content, receipts, outcome: { kind, content } };
  if (kind === "continue" && detail) return { replyBody: detail, receipts, outcome: { kind, text: detail } };
  if ((kind === "scope_change" || kind === "question" || kind === "failure" || kind === "interrupted") && detail) {
    return { replyBody, receipts, outcome: { kind, text: detail } };
  }
  return { replyBody, receipts };
}

export async function buildSteeringPrompt(root: string, internal: RunTurnInternal, localReview: boolean): Promise<string> {
  const { task, step } = internal;
  const corrections = steeringCommandsForStep(task, step.id, { includeAcknowledged: !internal.reviewer });
  const textWithAttachments = (id: string, text: string) =>
    withAttachmentReferences(text, root, task.messages.find((message) => message.id === id)?.attachments);
  const sections = internal.prompt ? [internal.prompt] : [];
  const remediation = task.reviewRemediation;
  if (!internal.reviewer && remediation?.authorStepId === step.id) {
    const instruction = internal.workspace.isRepo && stepModifiesRepo(step)
      ? "Address the complete batch within the authorized scope. Report what changed and the evidence for each finding before submitting the revised task branch."
      : "Resolve the findings within the authorized scope.";
    sections.push(["## Outstanding review findings", remediation.findings, instruction].join("\n\n"));
  }
  const attempt = task.activeSteeringAttempt;
  if (attempt?.phase === "followup" && attempt.stepId === step.id) {
    const saved = await readTextFile(root, path.join(root, "data", "runs", attempt.runId, "summary.md"));
    sections.push([
      "## Previous attempt",
      attempt.repairReason,
      attempt.deferredChecks?.length ? "Rerun these checks before submitting: " + JSON.stringify(attempt.deferredChecks) : undefined,
      saved?.trim().slice(0, 12_000)
    ].filter(Boolean).join("\n\n"));
  }
  if (internal.reviewer) {
    const accepted = (task.steeringCommands ?? []).filter(({ receipt }) => receipt !== undefined);
    if (accepted.length) {
      sections.push([
        "## Corrections",
        "Verify each correction against the artifact and available checks. Request changes if the result or evidence does not satisfy it.",
        JSON.stringify(accepted.map(({ id, actor, text, receipt }) => ({ id, actor, text: textWithAttachments(id, text), receipt })), null, 2)
      ].join("\n\n"));
    }
  } else if (!isWorkflowPlanningStep(step, task.workflowRun) && !internal.workspace.isRepo && !step.modifiesRepo) {
    sections.push('Report the native deliverable as {"outcome":"artifact","content":"<deliverable or verified artifact summary>"}. For a blocker, emit {"outcome":"question","text":"<decision needed>"} or {"outcome":"failure","text":"<failure details>"}.');
  }
  if (internal.workspace.isRepo && step.kind === "agent_turn" && stepModifiesRepo(step)) {
    if (task.pendingNativeHandoff?.stepId === step.id) {
      sections.push('A checked commit awaits submission. Leave files untouched and return {"outcome":"submit","files":[],"content":"Retry the checked commit."}.');
    } else {
      const operations = localReview ? "staging, checks and the local commit" : "staging, checks, commit and push";
      sections.push(`Mission Control handles ${operations} for this step. Leave your edits unstaged. Return {"outcome":"submit","files":["path/to/file"],"content":"<summary and checks>"} with every intended changed file relative to the worktree, including deletions. Use literal paths only. If sandbox restrictions prevent dependency setup or testing, describe that in the summary. Report a genuine blocker preventing further local work as {"outcome":"failure","text":"<blocker>"}.`);
    }
    if (localReview) {
      if (!task.pendingNativeHandoff) sections.push('Work through the approved plan in testable increments. Implement the next unfinished part now. If the work spans turns, after making new edits return {"outcome":"continue","text":"<completed work, checks, remaining work and next concrete edit>"}. Mission Control verifies progress and resumes automatically. Submit only when all local work is complete. List remote-only checks as pending for CI after publication and flag manual verification separately.');
      sections.push('If verification times out under host resource pressure and no check reported a code failure, return {"outcome":"verification_deferred","checks":[{"name":"<exact verification command without secrets>","status":"timed_out"}]}. Mission Control independently checks host load before retrying. After retrying, run each exact command separately in the worktree and include their names in the submit result as "verifiedChecks" only when they pass.');
      sections.push("Leave independent review to the Local review step, which runs in this same worktree. The ticket branch stays local until the reviewer approves it. Mission Control handles the first push after review. Do not stage, commit, push, or open a pull request.");
    }
  }
  if (task.workflowRun?.reviewPolicy?.implementationStepId === step.id) {
    sections.push('If the work needs a change to the authorized scope, stop further writes and return {"outcome":"scope_change","text":"<decision needed>"} so the operator can review a revised plan.');
  }
  if (step.branch?.["no_change"]) {
    sections.push('If the existing base already satisfies the requested outcome, report {"outcome":"no_change","reason":"<why the work needs no edits>","evidence":["<specific checks, files, or findings>"]}. Leave the task branch unchanged and clean. Mission Control will verify the base and run the configured checks.');
  }
  if (corrections.length) {
    sections.push(formatSteeringCommands(corrections, ({ id, text }) => textWithAttachments(id, text)));
  }
  return sections.join("\n\n");
}

export function hasSteeringFollowup(task: HarnessTask): boolean {
  const attempt = task.activeSteeringAttempt;
  return attempt?.phase === "followup" && attempt.stepId === task.workflowRun?.currentStepId;
}

export function matchesPreparedPlan(prepared: WorkflowRun | undefined, current: WorkflowRun): boolean {
  return JSON.stringify(prepared?.executionContract) === JSON.stringify(current.executionContract) &&
    prepared?.planDecision?.contractKey === current.planDecision?.contractKey &&
    prepared?.reviewPolicy?.revision === current.reviewPolicy?.revision &&
    reviewPlanArtifact(prepared)?.version === reviewPlanArtifact(current)?.version;
}
