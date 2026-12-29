import { createHash, randomUUID } from "node:crypto";
import type { ModelCostClass } from "../agents/config/types.ts";
import type { Rates } from "../metrics/report.ts";

export type ReviewTeamRoleId = "correctness" | "test-coverage";
export type ReviewTeamDecision = "approve" | "request_changes" | "incomplete";

export interface ReviewTeamRole {
  id: ReviewTeamRoleId;
  label: string;
  instructions: string;
  model: { toolId: string; modelPoolId: string; name?: string; identity?: string };
  skills: string[];
  permittedEvidence: string[];
  estimatedCost: { billing: ModelCostClass; rates?: Rates };
}

export interface ReviewTeamConfig {
  version: number;
  roles: ReviewTeamRole[];
  maxConcurrency: number;
}

export interface ReviewTeamSnapshot {
  id: string;
  baseRevision: string;
  candidateRevision: string;
  diff: string;
  evidence: string;
  inputHash: string;
}

export interface ReviewTeamFinding {
  roleId: ReviewTeamRoleId;
  severity: string;
  title: string;
  rationale: string;
  evidence: string;
  filePath?: string;
  startLine?: number;
}

export interface ConsolidatedReviewFinding extends Omit<ReviewTeamFinding, "roleId"> {
  roles: ReviewTeamRoleId[];
}

export interface ReviewTeamVerdict {
  decision: ReviewTeamDecision;
  summary: string;
  findings: ReviewTeamFinding[];
}

export type ReviewTeamRoleResult =
  | { status: "pending" | "running" | "interrupted" | "cancelled"; inputHash?: string }
  | { status: "completed"; verdict: ReviewTeamVerdict; inputHash?: string }
  | { status: "failed"; error: string; inputHash?: string };

export interface ReviewTeamRun {
  id: string;
  outerRunId?: string;
  configVersion: number;
  snapshot: Pick<ReviewTeamSnapshot, "id" | "baseRevision" | "candidateRevision" | "inputHash"> & Partial<Pick<ReviewTeamSnapshot, "diff" | "evidence">>;
  status: "running" | "completed" | "incomplete" | "cancelled";
  roleResults: Partial<Record<ReviewTeamRoleId, ReviewTeamRoleResult>>;
  decision?: "approved" | "changes_requested" | "incomplete";
  findings?: ConsolidatedReviewFinding[];
  disagreement?: boolean;
}

export function createReviewTeamSnapshot(input: {
  baseRevision: string;
  candidateRevision: string;
  diff: string;
  evidence: string;
}): ReviewTeamSnapshot {
  const immutable = {
    baseRevision: input.baseRevision,
    candidateRevision: input.candidateRevision,
    diff: input.diff,
    evidence: input.evidence
  };
  const inputHash = createHash("sha256").update(JSON.stringify(immutable)).digest("hex");
  return Object.freeze({ id: randomUUID(), ...immutable, inputHash });
}

export function consolidateReviewTeamResults(
  config: ReviewTeamConfig,
  roleResults: Partial<Record<ReviewTeamRoleId, ReviewTeamRoleResult>>
): Pick<ReviewTeamRun, "roleResults" | "decision" | "findings" | "disagreement"> {
  const required = config.roles.map(({ id }) => roleResults[id]);
  const completed = required.filter((result): result is Extract<ReviewTeamRoleResult, { status: "completed" }> => result?.status === "completed");
  const complete = completed.length === config.roles.length;
  const decisions = new Set(completed.map(({ verdict }) => verdict.decision));
  const disagreement = complete && decisions.size > 1;
  const findings = new Map<string, ConsolidatedReviewFinding>();
  for (const result of completed) {
    for (const finding of result.verdict.findings) {
      const key = [finding.filePath ?? "", finding.startLine ?? "", finding.title.trim().toLocaleLowerCase()].join("\0");
      const existing = findings.get(key);
      if (existing) {
        existing.roles.push(finding.roleId);
        if (finding.rationale !== existing.rationale) existing.rationale += `\n\n${finding.roleId}: ${finding.rationale}`;
        if (finding.evidence !== existing.evidence) existing.evidence += `\n\n${finding.roleId} evidence: ${finding.evidence}`;
      } else {
        const { roleId, ...rest } = finding;
        findings.set(key, { ...rest, roles: [roleId] });
      }
    }
  }
  const decision = !complete || completed.some(({ verdict }) => verdict.decision === "incomplete")
    ? "incomplete"
      : completed.some(({ verdict }) => verdict.decision === "request_changes")
      ? "changes_requested"
      : "approved";
  return { roleResults, decision, findings: [...findings.values()], disagreement };
}

function abortError(): Error {
  return new Error("Review team run cancelled.");
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function runReviewTeam(options: {
  config: ReviewTeamConfig;
  snapshot: ReviewTeamSnapshot;
  execute: (role: ReviewTeamRole, snapshot: ReviewTeamSnapshot, signal: AbortSignal) => Promise<ReviewTeamVerdict>;
  isCurrent: () => boolean | Promise<boolean>;
  timeoutMs?: number;
  signal?: AbortSignal;
  initialRoleResults?: Partial<Record<ReviewTeamRoleId, ReviewTeamRoleResult>>;
  runId?: string;
  onProgress?: (roleResults: Partial<Record<ReviewTeamRoleId, ReviewTeamRoleResult>>) => void | Promise<void>;
}): Promise<ReviewTeamRun> {
  const { config, snapshot } = options;
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  const roleResults: Partial<Record<ReviewTeamRoleId, ReviewTeamRoleResult>> = { ...options.initialRoleResults };
  const roles = config.roles;
  let checkingCurrent = false;
  const freshnessMonitor = setInterval(() => {
    if (checkingCurrent || controller.signal.aborted) return;
    checkingCurrent = true;
    void Promise.resolve().then(options.isCurrent).then(current => {
      if (!current) controller.abort();
    }).catch(() => controller.abort()).finally(() => { checkingCurrent = false; });
  }, 250);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < roles.length && !controller.signal.aborted) {
      const role = roles[next++];
      if (!role) continue;
      if (roleResults[role.id]?.status === "completed") continue;
      roleResults[role.id] = { status: "running", inputHash: snapshot.inputHash } as ReviewTeamRoleResult;
      await options.onProgress?.(structuredClone(roleResults));
      if (controller.signal.aborted) {
        roleResults[role.id] = { status: "cancelled" };
        return;
      }
      const roleController = new AbortController();
      const abortRole = (): void => roleController.abort();
      controller.signal.addEventListener("abort", abortRole, { once: true });
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; roleController.abort(); }, options.timeoutMs ?? 120_000);
      try {
        const verdict = await raceAbort(options.execute(role, snapshot, roleController.signal), roleController.signal);
        if (!await options.isCurrent()) {
          controller.abort();
          roleResults[role.id] = { status: "cancelled" };
          return;
        }
        if (!controller.signal.aborted) roleResults[role.id] = { status: "completed", verdict, inputHash: snapshot.inputHash };
      } catch (error) {
        roleResults[role.id] = controller.signal.aborted || options.signal?.aborted || !await options.isCurrent()
          ? { status: "cancelled" }
          : timedOut
            ? { status: "failed", error: "Reviewer timed out.", inputHash: snapshot.inputHash }
          : { status: "failed", error: error instanceof Error ? error.message : String(error), inputHash: snapshot.inputHash };
      } finally {
        clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abortRole);
        await options.onProgress?.(structuredClone(roleResults));
      }
    }
  };
  const workerCount = Math.max(1, Math.min(roles.length, Math.trunc(config.maxConcurrency) || 1));
  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } catch (error) {
    cancel();
    throw error;
  } finally {
    clearInterval(freshnessMonitor);
    options.signal?.removeEventListener("abort", cancel);
  }
  const current = await options.isCurrent();
  const cancelled = !current || controller.signal.aborted ||
    Object.values(roleResults).some(result => result?.status === "cancelled");
  const consolidated = consolidateReviewTeamResults(config, roleResults);
  return {
    id: options.runId ?? randomUUID(),
    configVersion: config.version,
    snapshot,
    status: cancelled ? "cancelled" : consolidated.decision === "incomplete" ? "incomplete" : "completed",
    ...consolidated,
    ...(cancelled ? { decision: "incomplete" as const } : {})
  };
}

export function recoverReviewTeamRun(run: Pick<ReviewTeamRun, "status" | "roleResults">): Pick<ReviewTeamRun, "status" | "roleResults"> {
  if (run.status !== "running") return run;
  return {
    status: "incomplete",
    roleResults: Object.fromEntries(Object.entries(run.roleResults).map(([id, result]) => [
      id,
      result?.status === "running" ? { status: "interrupted", ...(result.inputHash ? { inputHash: result.inputHash } : {}) } : result
    ])) as ReviewTeamRun["roleResults"]
  };
}

export function canRetryReviewRole(
  result: ReviewTeamRoleResult,
  currentInputHash: string,
  consumedBudget: number,
  totalBudget?: number
): boolean {
  return (result.status === "failed" || result.status === "interrupted") && result.inputHash === currentInputHash &&
    Number.isFinite(consumedBudget) && (totalBudget === undefined || (Number.isFinite(totalBudget) && consumedBudget < totalBudget));
}
