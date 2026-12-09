import { appModelPoolForTool } from "./config/preferences.ts";
import path from "node:path";

import { readJsonFile, writeJsonFile } from "../infra/fs.ts";
import { ensureHarnessRepository } from "../bootstrap/repository.ts";
import { loadHarnessSettings } from "../settings.ts";
import { loadAgentConfig } from "./config/store.ts";
import { loadUsageSnapshots } from "./config/usage-store.ts";
import { legacyStageOwners, workflowFamilyId, workflowPreference } from "../workflows/preferences.ts";
import {
  formatNoRouteMessage,
  formatPinRouteFailure,
  poolSupportsEffort,
  routeAgent,
  validatePinnedPool
} from "./config/optimizer.ts";
import type { AgentConfigBundle } from "./config/types.ts";
import {
  buildRouteRequest,
  enrichRouteRequest,
  roleCapability,
  type EnrichRouteRequestOptions
} from "./stage-routing.ts";
import type { EffortLevel, HarnessTask, ModelPoolId, ToolId } from "../types.ts";
import { resolveWorkflowStepEffort } from "./workflow-effort.ts";
import {
  assertValidWorkflowStep,
  isWorkflowAgentTool,
  loadAllWorkflows,
  loadWorkflow,
  resolveStepAgent,
  type WorkflowDefinition
} from "../workflows/index.ts";
import { resolveStepExtensions } from "./extensions/launch.ts";
import type { ToolExtension } from "./extensions/types.ts";
import {
  loadStageModelPoolOverrides,
  lookupStageModelPoolOverride
} from "./stage-model-pools.ts";

export interface StageAgentOverrides {
  overrides: Record<string, ToolId>;
  /** Legacy step-only keys that match multiple workflows; require explicit operator choice. */
  ambiguousLegacy?: Record<string, ToolId>;
}

export function stageOverrideKey(workflowId: string, stepId: string): string {
  return `${workflowId}:${stepId}`;
}

export function isScopedOverrideKey(key: string): boolean {
  return key.includes(":");
}

export function lookupStageAgentOverride(
  overrides: StageAgentOverrides,
  workflowId: string,
  stepId: string
): ToolId | undefined {
  return overrides.overrides[stageOverrideKey(workflowId, stepId)];
}

export interface ResolvedStageAgent {
  stage: string;
  role: string;
  agent: ToolId | null;
  source: "override" | "step" | "workflow-default" | "harness-default" | "none";
  override?: ToolId;
}

/** A fully resolved routing decision: a concrete tool + model pool for a role. */
export interface ResolvedRouting {
  toolId: ToolId;
  modelPoolId: ModelPoolId;
  preferred: ToolId;
  source: "preferred" | "optimizer-fallback" | "pin" | "quality-exception";
  supportsEffort: boolean;
  effectiveEffort?: EffortLevel;
  /** Resolved extension ids to enable for this launch. */
  extensions: string[];
  /** Full extension entries for launch injection. */
  extensionEntries: ToolExtension[];
  /** Human-readable routing decision from the optimizer. */
  routeReason?: string;
}

function stageAgentsPath(root: string): string {
  return path.join(root, "data", "state", "stage-agents.json");
}

async function migrateLegacyStageOverrides(
  root: string,
  config: StageAgentOverrides
): Promise<{ config: StageAgentOverrides; migrated: boolean }> {
  const stepToWorkflows = legacyStageOwners(await loadAllWorkflows(root));

  let migrated = false;
  const nextOverrides = { ...config.overrides };
  const ambiguousLegacy = { ...config.ambiguousLegacy };

  for (const [key, agent] of Object.entries(config.overrides)) {
    if (isScopedOverrideKey(key)) continue;

    const owners = [...(stepToWorkflows.get(key) ?? [])];
    delete nextOverrides[key];
    migrated = true;

    if (owners.length === 1) {
      nextOverrides[stageOverrideKey(owners[0]!, key)] = agent;
    } else {
      ambiguousLegacy[key] = agent;
    }
  }

  const nextConfig: StageAgentOverrides = {
    overrides: nextOverrides,
    ...(Object.keys(ambiguousLegacy).length ? { ambiguousLegacy } : {})
  };
  return { config: nextConfig, migrated };
}

export async function loadStageAgentOverrides(root: string): Promise<StageAgentOverrides> {
  await ensureHarnessRepository(root);
  const raw = await readJsonFile<StageAgentOverrides>(root, stageAgentsPath(root), { overrides: {} });
  const { config, migrated } = await migrateLegacyStageOverrides(root, raw);
  if (migrated) {
    await saveStageAgentOverrides(root, config);
  }
  return config;
}

/**
 * Whether `agentId` is a registered agent tool. The agent dropdown is built from
 * the agent config bundle's tools, so that bundle is the single source of truth
 * for which agents are eligible to be assigned to a workflow step.
 */
export async function isRegisteredAgent(root: string, agentId: string): Promise<boolean> {
  const bundle = await loadAgentConfig(root);
  return bundle.tools.some((tool) => tool.id === agentId);
}

export function unregisteredAgentMessage(agentId: string): string {
  return `Agent "${agentId}" is not registered. Choose an agent from the dropdown.`;
}

/**
 * Whether `poolId` is a registered model pool. The model dropdown is filtered
 * from the agent config bundle's pools, so that bundle is the single source of
 * truth for which pools are eligible to be pinned to a workflow step.
 */
export async function isRegisteredModelPool(root: string, poolId: string): Promise<boolean> {
  const bundle = await loadAgentConfig(root);
  return bundle.pools.some((pool) => pool.id === poolId);
}

export function unregisteredModelPoolMessage(poolId: string): string {
  return `Model pool "${poolId}" is not registered. Choose a model from the dropdown.`;
}

async function saveStageAgentOverrides(root: string, config: StageAgentOverrides): Promise<void> {
  await writeJsonFile(root, stageAgentsPath(root), config);
}

export async function setStageAgentOverride(
  root: string,
  stage: string,
  agent: ToolId,
  workflowId = "code-feature"
): Promise<StageAgentOverrides> {
  const workflow = await loadWorkflow(root, workflowId);
  assertValidWorkflowStep(workflow, stage);
  const step = workflow.steps[stage]!;
  if (step.agent === "none") {
    throw new Error(`Step "${stage}" does not use an agent.`);
  }
  const agentConfig = await loadAgentConfig(root);
  const tool = agentConfig.tools.find((entry) => entry.id === agent);
  if (!tool) throw new Error(unregisteredAgentMessage(agent));
  if (!tool.enabled) throw new Error(`Agent "${agent}" is disabled.`);
  const overrides = await loadStageAgentOverrides(root);
  overrides.overrides[stageOverrideKey(workflowId, stage)] = agent;
  await saveStageAgentOverrides(root, overrides);
  return overrides;
}

export async function bulkSetStageAgentOverrides(
  root: string,
  stages: string[],
  agent: ToolId,
  workflowId = "code-feature"
): Promise<StageAgentOverrides> {
  if (!stages.length) {
    throw new Error("At least one stage is required.");
  }
  const workflow = await loadWorkflow(root, workflowId);
  const config = await loadStageAgentOverrides(root);
  const agentConfig = await loadAgentConfig(root);
  for (const stage of stages) {
    assertValidWorkflowStep(workflow, stage);
    const step = workflow.steps[stage]!;
    if (step.agent === "none") {
      throw new Error(`Step "${stage}" does not use an agent.`);
    }
    const tool = agentConfig.tools.find((entry) => entry.id === agent);
    if (!tool) throw new Error(unregisteredAgentMessage(agent));
    if (!tool.enabled) throw new Error(`Agent "${agent}" is disabled.`);
    config.overrides[stageOverrideKey(workflowId, stage)] = agent;
  }
  await saveStageAgentOverrides(root, config);
  return config;
}

export async function clearStageAgentOverride(
  root: string,
  stage: string,
  workflowId = "code-feature"
): Promise<StageAgentOverrides> {
  const workflow = await loadWorkflow(root, workflowId);
  assertValidWorkflowStep(workflow, stage);
  const config = await loadStageAgentOverrides(root);
  delete config.overrides[stageOverrideKey(workflowId, stage)];
  await saveStageAgentOverrides(root, config);
  return config;
}

export async function adoptAmbiguousLegacyOverride(
  root: string,
  stepId: string,
  workflowId: string
): Promise<StageAgentOverrides> {
  const config = await loadStageAgentOverrides(root);
  const agent = config.ambiguousLegacy?.[stepId];
  if (!agent) {
    throw new Error(`No ambiguous legacy override for step "${stepId}".`);
  }
  await setStageAgentOverride(root, stepId, agent, workflowId);
  const validated = await loadStageAgentOverrides(root);
  const nextAmbiguous = { ...validated.ambiguousLegacy };
  delete nextAmbiguous[stepId];
  if (Object.keys(nextAmbiguous).length) {
    validated.ambiguousLegacy = nextAmbiguous;
  } else {
    delete validated.ambiguousLegacy;
  }
  await saveStageAgentOverrides(root, validated);
  return validated;
}

export async function resolveAgentForStep(
  root: string,
  workflowId: string,
  stepId: string,
  taskOverrides?: Partial<Record<string, ToolId>>
): Promise<ToolId | null> {
  const [workflow, overrides, settings] = await Promise.all([
    loadWorkflow(root, workflowId),
    loadStageAgentOverrides(root),
    loadHarnessSettings(root)
  ]);
  return resolveStepAgent(workflow, overrides, stepId, settings.defaultAgent, taskOverrides);
}

/** Return only an explicit tool selection. Auto role defaults remain preferences. */
export function explicitToolForStep(
  workflow: WorkflowDefinition,
  overrides: StageAgentOverrides,
  stepId: string,
  taskOverrides?: Partial<Record<string, ToolId>>
): ToolId | undefined {
  const taskOverride = taskOverrides?.[stepId];
  if (taskOverride) return taskOverride;
  const stageOverride = workflowPreference(workflow, id => lookupStageAgentOverride(overrides, id, stepId));
  if (stageOverride) return stageOverride;
  const step = workflow.steps[stepId];
  if (!step) return undefined;
  if (isWorkflowAgentTool(step.agent)) return step.agent;
  if (step.agent === "author" || step.agent === "reviewer") {
    const roleDefault = workflow.defaults[step.agent];
    return roleDefault === "auto" ? undefined : roleDefault;
  }
  return undefined;
}

function routingFromResult(
  bundle: AgentConfigBundle,
  preferred: ToolId,
  routed: NonNullable<ReturnType<typeof routeAgent>>,
  extensions: string[],
  extensionEntries: ResolvedRouting["extensionEntries"],
  source: ResolvedRouting["source"]
): ResolvedRouting {
  return {
    toolId: routed.toolId,
    modelPoolId: routed.modelPoolId,
    preferred,
    source,
    supportsEffort: poolSupportsEffort(
      bundle.tools.find((tool) => tool.id === routed.toolId)!,
      bundle.pools.find((pool) => pool.id === routed.modelPoolId)!
    ),
    ...(routed.effectiveEffort ? { effectiveEffort: routed.effectiveEffort } : {}),
    extensions,
    extensionEntries,
    routeReason: routed.reason
  };
}

export interface SessionPoolHint {
  agent: ToolId;
  modelPoolId: ModelPoolId;
}

export async function resolveStepRouting(
  root: string,
  workflowId: string,
  stepId: string,
  taskOverrides?: Partial<Record<string, ToolId>>,
  taskModelPoolOverrides?: Partial<Record<string, ModelPoolId>>,
  cwd?: string,
  sessionPoolHint?: SessionPoolHint,
  taskReasoningExceptions?: HarnessTask["stageReasoningExceptions"],
  taskEffortContext?: Pick<HarnessTask, "effort" | "stageEffortOverrides">,
  runtimeEligibility?: EnrichRouteRequestOptions
): Promise<ResolvedRouting | null> {
  const [workflow, overrides, modelPoolOverrides, settings, bundle, usage] = await Promise.all([
    loadWorkflow(root, workflowId),
    loadStageAgentOverrides(root),
    loadStageModelPoolOverrides(root),
    loadHarnessSettings(root),
    loadAgentConfig(root),
    loadUsageSnapshots(root)
  ]);
  const step = workflow.steps[stepId];
  const desiredEffort = step
    ? await resolveWorkflowStepEffort(root, workflow, stepId, taskEffortContext ?? {})
    : undefined;
  const preferred = resolveStepAgent(workflow, overrides, stepId, settings.defaultAgent, taskOverrides);
  if (!preferred) return null;
  const explicitlySelectedTool = explicitToolForStep(workflow, overrides, stepId, taskOverrides);

  const resolvedExtensions = await resolveStepExtensions({
    root,
    toolId: preferred,
    ...(step ? { step } : {}),
    ...(cwd ? { cwd } : {})
  });

  const capability = roleCapability(step?.agent);
  const routeRequest = await enrichRouteRequest(
    root,
    bundle,
    buildRouteRequest(capability, workflowFamilyId(workflow), step, preferred, desiredEffort),
    cwd,
    runtimeEligibility
  );

  const pinRouting = (
    poolId: ModelPoolId,
    source: ResolvedRouting["source"],
    reason: string,
    allowLowerReasoningClass = false,
    allowPoolToolSelection = false
  ): Promise<ResolvedRouting | null> => {
    const pinnedPool = bundle.pools.find((pool) => pool.id === poolId);
    const selectedToolId = allowPoolToolSelection && !explicitlySelectedTool
      ? pinnedPool?.toolId ?? preferred
      : preferred;
    const validation = validatePinnedPool(
      bundle, usage,
      allowLowerReasoningClass ? { ...routeRequest, allowLowerReasoningClass: true } : routeRequest,
      selectedToolId, poolId
    );
    if (!validation.ok) return Promise.resolve(null);
    const selectedExtensions = selectedToolId === preferred
      ? Promise.resolve(resolvedExtensions)
      : resolveStepExtensions({
          root,
          toolId: selectedToolId,
          ...(step ? { step } : {}),
          ...(cwd ? { cwd } : {})
        });
    return selectedExtensions.then((extensions) => ({
      toolId: selectedToolId,
      modelPoolId: poolId,
      preferred,
      source,
      supportsEffort: poolSupportsEffort(
        bundle.tools.find((tool) => tool.id === selectedToolId)!, validation.pool
      ),
      ...(validation.effectiveEffort ? { effectiveEffort: validation.effectiveEffort } : {}),
      extensions: extensions.enabledIds,
      extensionEntries: extensions.entries,
      routeReason: reason
    }));
  };

  if (taskModelPoolOverrides?.[stepId]) {
    return pinRouting(
      taskModelPoolOverrides[stepId]!, "pin", `pinned ${capability} → ${preferred}/${taskModelPoolOverrides[stepId]}`,
      false, true
    );
  }

  const acceptedReasoningException = taskReasoningExceptions?.[stepId];
  if (acceptedReasoningException) {
    return pinRouting(
      acceptedReasoningException.modelPoolId,
      "quality-exception",
      `accepted lower reasoning class → ${preferred}/${acceptedReasoningException.modelPoolId}`,
      true,
      true
    );
  }

  const workflowPoolId = workflowPreference(workflow, id => lookupStageModelPoolOverride(modelPoolOverrides, id, stepId));
  if (workflowPoolId && !taskModelPoolOverrides?.[stepId]) {
    const pool = bundle.pools.find((entry) => entry.id === workflowPoolId);
    if (pool && (!explicitlySelectedTool || pool.toolId === explicitlySelectedTool)) {
      return pinRouting(
        workflowPoolId,
        "preferred",
        `workflow default → ${pool.toolId}/${workflowPoolId}`,
        false,
        true
      );
    }
    return null;
  }

  const appPoolId = appModelPoolForTool(settings, bundle, preferred);
  if (appPoolId) {
    return pinRouting(appPoolId, "preferred", `app default → ${preferred}/${appPoolId}`);
  }

  if (step?.kind !== "review" && sessionPoolHint && (!explicitlySelectedTool || sessionPoolHint.agent === explicitlySelectedTool)) {
    const resumed = await pinRouting(
      sessionPoolHint.modelPoolId,
      "preferred",
      `resume session pool → ${sessionPoolHint.agent}/${sessionPoolHint.modelPoolId}`,
      false,
      true
    );
    if (resumed) return resumed;
  }

  const routed = routeAgent(bundle, usage, routeRequest);
  if (!routed) return null;
  return routingFromResult(
    bundle,
    preferred,
    routed,
    resolvedExtensions.enabledIds,
    resolvedExtensions.entries,
    routed.toolId === preferred ? "preferred" : "optimizer-fallback"
  );
}

export async function formatStepNoRouteMessage(
  root: string,
  workflowId: string,
  stepId: string,
  taskOverrides?: Partial<Record<string, ToolId>>,
  taskModelPoolOverrides?: Partial<Record<string, ModelPoolId>>,
  taskEffortContext?: Pick<HarnessTask, "effort" | "stageEffortOverrides">,
  runtimeEligibility?: EnrichRouteRequestOptions
): Promise<string> {
  const [workflow, overrides, modelPoolOverrides, bundle, usage] = await Promise.all([
    loadWorkflow(root, workflowId),
    loadStageAgentOverrides(root),
    loadStageModelPoolOverrides(root),
    loadAgentConfig(root),
    loadUsageSnapshots(root)
  ]);
  const step = workflow.steps[stepId];
  const desiredEffort = step
    ? await resolveWorkflowStepEffort(root, workflow, stepId, taskEffortContext ?? {})
    : undefined;
  const settings = await loadHarnessSettings(root);
  const preferred = resolveStepAgent(workflow, overrides, stepId, settings.defaultAgent, taskOverrides);
  if (!preferred) {
    return `No agent configured for workflow step "${stepId}".`;
  }
  const explicitlySelectedTool = explicitToolForStep(workflow, overrides, stepId, taskOverrides);
  const capability = roleCapability(step?.agent);
  const routeRequest = await enrichRouteRequest(
    root,
    bundle,
    buildRouteRequest(capability, workflowFamilyId(workflow), step, preferred, desiredEffort),
    undefined,
    runtimeEligibility
  );
  const workflowPoolId = workflowPreference(workflow, id => lookupStageModelPoolOverride(modelPoolOverrides, id, stepId));
  const workflowPool = bundle.pools.find((entry) => entry.id === workflowPoolId);
  const overridePoolId = taskModelPoolOverrides?.[stepId] ?? workflowPool?.id ??
    appModelPoolForTool(settings, bundle, preferred);
  if (overridePoolId) {
    const pinnedPool = bundle.pools.find((entry) => entry.id === overridePoolId);
    const pinnedTool = !explicitlySelectedTool ? pinnedPool?.toolId ?? preferred : preferred;
    const validation = validatePinnedPool(bundle, usage, routeRequest, pinnedTool, overridePoolId);
    if (!validation.ok) {
      return formatPinRouteFailure(pinnedTool, overridePoolId, validation);
    }
  }
  return formatNoRouteMessage(bundle, capability, usage, routeRequest);
}

export function buildResolvedStageAgents(
  workflow: WorkflowDefinition,
  overrides: StageAgentOverrides,
  defaultAgent: ToolId
): ResolvedStageAgent[] {
  return Object.entries(workflow.steps).map(([stage, step]) => {
    const override = workflowPreference(workflow, id => lookupStageAgentOverride(overrides, id, stage));
    const agent = resolveStepAgent(workflow, overrides, stage, defaultAgent);
    const source: ResolvedStageAgent["source"] =
      step.agent === "none"
        ? "none"
        : override
          ? "override"
          : isWorkflowAgentTool(step.agent)
            ? "step"
            : step.agent === "author" || step.agent === "reviewer"
              ? "workflow-default"
              : "harness-default";
    return {
      stage,
      role: step.agent,
      agent,
      source,
      ...(override ? { override } : {})
    };
  });
}
