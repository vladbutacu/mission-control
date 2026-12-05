import { loadAgentConfig } from "../core/agents/config/store.ts";
import { routeAgent } from "../core/agents/config/optimizer.ts";
import { clearRuntimePoolExhaustion, loadUsageSnapshots } from "../core/agents/config/usage-store.ts";
import { classifyProviderFailure } from "../core/agents/provider-failure.ts";
import { observeProviderCondition, resolveProviderCondition } from "../core/agents/provider-conditions.ts";
import type { HarnessRun } from "../core/types.ts";
import type { RunTurnInternal } from "./types.ts";

function conditionReasonLabel(reason: string): string {
  switch (reason) {
    case "credits-exhausted": return "provider quota is exhausted";
    case "rate-limited": return "provider is rate limiting requests";
    case "authentication-failed": return "provider authentication failed";
    case "missing-executable": return "the tool executable could not be found";
    case "execution-mode-unsupported": return "the tool cannot enforce this stage's execution mode";
    default: return "the provider reported a failure";
  }
}

export async function recordProviderTurnCondition(
  root: string,
  internal: RunTurnInternal,
  run: HarnessRun,
  failureText: string,
  completedAt: string
): Promise<void> {
  const failure = classifyProviderFailure(failureText);
  if (!failure) return;
  const poolScoped = failure.reason === "credits-exhausted" || failure.reason === "rate-limited";
  await observeProviderCondition(root, {
    scope: poolScoped
      ? { kind: "pool", toolId: internal.agent, modelPoolId: internal.modelPoolId, taskId: internal.task.id }
      : { kind: failure.reason === "execution-mode-unsupported" ? "stage" : "tool", toolId: internal.agent,
          taskId: internal.task.id,
          ...(failure.reason === "execution-mode-unsupported" ? { stageId: internal.step.id } : {}) },
    reason: failure.reason,
    evidenceAt: completedAt,
    severity: failure.reason === "credits-exhausted" || failure.reason === "missing-executable" ? "critical" : "warning",
    summary: `${internal.agent} ${conditionReasonLabel(failure.reason)}${poolScoped ? ` for ${internal.modelPoolId}` : ""}.`,
    affectedStages: [internal.step.id],
    suggestedAction: failure.reason === "credits-exhausted" || failure.reason === "rate-limited"
      ? { kind: "refresh-usage", label: "Refresh usage" }
      : failure.reason === "execution-mode-unsupported"
        ? { kind: "inspect-alternatives", label: "Inspect alternatives" }
        : { kind: "probe-tool", label: "Retry tool probe" },
    ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
    taskTitle: internal.task.title,
    runId: run.id
  });
}

export async function resolveRecoveredProviderTurnConditions(
  root: string,
  internal: RunTurnInternal,
  completedAt: string
): Promise<void> {
  const preferredTool = internal.routingContext?.routing.preferred ?? internal.agent;
  await Promise.all([
    resolveProviderCondition(root, { kind: "pool", toolId: internal.agent, modelPoolId: internal.modelPoolId }, "credits-exhausted", completedAt),
    resolveProviderCondition(root, { kind: "pool", toolId: internal.agent, modelPoolId: internal.modelPoolId }, "rate-limited", completedAt),
    resolveProviderCondition(root, { kind: "tool", toolId: internal.agent }, "authentication-failed", completedAt),
    resolveProviderCondition(root, { kind: "tool", toolId: internal.agent }, "missing-executable", completedAt),
    resolveProviderCondition(root, { kind: "stage", toolId: internal.agent, taskId: internal.task.id, stageId: internal.step.id }, "execution-mode-unsupported", completedAt),
    resolveProviderCondition(root, { kind: "stage", toolId: preferredTool, taskId: internal.task.id, stageId: internal.step.id }, "stage-blocked", completedAt)
  ]);
  await clearRuntimePoolExhaustion(root, internal.agent, internal.modelPoolId);
}

export async function recordSuccessfulFallback(root: string, internal: RunTurnInternal, run: HarnessRun, completedAt: string): Promise<void> {
  const context = internal.routingContext;
  if (context?.routing.source !== "optimizer-fallback") return;
  const [bundle, usage] = await Promise.all([loadAgentConfig(root), loadUsageSnapshots(root)]);
  const rejected = context.explanation?.rejected ?? [];
  const modeRejected = rejected.filter((candidate) => candidate.reason === "unsupported-mode");
  let skippedToolId: string | undefined;
  let modeWasCause = false;
  if (modeRejected.length) {
    const { executionMode: _executionMode, ...withoutExecutionMode } = context.routeRequest;
    const hypothetical = routeAgent(bundle, usage, withoutExecutionMode);
    const wouldHaveWon = modeRejected.find((candidate) =>
      candidate.toolId === hypothetical?.toolId && candidate.modelPoolId === hypothetical?.modelPoolId
    );
    if (wouldHaveWon) {
      skippedToolId = wouldHaveWon.toolId;
      modeWasCause = true;
    }
  }
  if (!skippedToolId) {
    const preferredTool = bundle.tools.find((tool) => tool.id === context.routing.preferred);
    const actionableReasons = new Set(["quota-exhausted", "not-installed", "missing-reasoning-class", "effort-mismatch"]);
    if (preferredTool?.enabled && rejected.some((candidate) =>
      candidate.toolId === preferredTool.id && actionableReasons.has(candidate.reason)
    )) skippedToolId = preferredTool.id;
  }
  if (!skippedToolId) return;
  const skipped = bundle.tools.find((tool) => tool.id === skippedToolId)?.displayName ?? skippedToolId;
  const selected = bundle.tools.find((tool) => tool.id === context.routing.toolId)?.displayName ?? internal.agent;
  const detail = modeWasCause
    ? `could not enforce the required mode for ${internal.step.id}`
    : `could not qualify for ${internal.step.id}`;
  const scope = { kind: "stage" as const, toolId: skippedToolId, taskId: internal.task.id, stageId: internal.step.id };
  await observeProviderCondition(root, {
    scope,
    reason: "preferred-tool-skipped",
    evidenceAt: completedAt,
    severity: "info",
    summary: `${skipped} ${detail}. ${selected} ran this step.`,
    affectedStages: [internal.step.id],
    suggestedAction: { kind: "inspect-alternatives", label: "Inspect alternatives" },
    taskTitle: internal.task.title,
    runId: run.id
  });
  await resolveProviderCondition(root, scope, "preferred-tool-skipped", completedAt);
  await resolveProviderCondition(root, scope, "stage-blocked", completedAt);
}
