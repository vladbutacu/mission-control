import { withPreparedRepository } from "../../core/bootstrap/repository.ts";

import { listAutonomyJobs } from "../../autonomy/jobs.ts";
import { attachAutonomyJobRuntime, listJobReviews } from "../../autonomy/runtime.ts";
import { listProjects } from "../../core/projects/registry.ts";
import { listProjectJobs } from "../../core/projects/scoped-autonomy.ts";
import { loadStageAgentOverrides } from "../../core/agents/stage-agents.ts";
import { loadStageModelPoolOverrides } from "../../core/agents/stage-model-pools.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { loadAllMergedExtensions } from "../../core/agents/extensions/launch.ts";
import { loadUsageSnapshots } from "../../core/agents/config/usage-store.ts";
import { getIntakeSession } from "../../core/intake/intake.ts";
import { loadHarnessSettings, readStoredSettings } from "../../core/settings.ts";
import { DEFAULT_WORKFLOW_ID, listWorkflowSummaries, loadWorkflow, toWorkflowMetadata } from "../../core/workflows/index.ts";
import { loadConnectorsState } from "../../connectors/connections.ts";
import { listAllMemoryPages } from "../../memory/store.ts";
import { editorSummaries } from "../../core/editors/registry.ts";
import { listAllRuns } from "../../core/tasks/runs.ts";
import { listTasks } from "../../core/tasks/tasks.ts";
import { listInflightTaskIds } from "../../runtime/sessions.ts";
import { listInteractiveWaits } from "../../terminal/interactive-control.ts";
import { type ServerOptions } from "./helpers.ts";
import { getBackupSchedule } from "../../core/backup/schedule.ts";

import type { StateDomain } from "../../shared/state-scopes.ts";

async function settingsState({root, testMode}: ServerOptions) {
  // Populate the shared workflow definitions before readers resolve their overrides.
  const defaultWorkflow = await loadWorkflow(root, DEFAULT_WORKFLOW_ID);
  const [workflows, settings, agentConfig, agentUsageSnapshots, agentExtensions, backupSchedule,
    stageAgents, stageModelPools] = await Promise.all([
    listWorkflowSummaries(root),
    loadHarnessSettings(root),
    loadAgentConfig(root),
    loadUsageSnapshots(root),
    loadAllMergedExtensions(root, { testMode: testMode === true }),
    getBackupSchedule(root),
    loadStageAgentOverrides(root),
    loadStageModelPoolOverrides(root)
  ]);
  return {
    workflows, settings, agentConfig, agentUsageSnapshots, agentExtensions, backupSchedule,
    workflow: await toWorkflowMetadata(root, defaultWorkflow, stageAgents),
    editors: editorSummaries(),
    activityThresholds: settings.activityThresholds,
    agents: agentConfig.tools.map(({ id, displayName, supportsEffort }) => ({ id, displayName, supportsEffort })),
    stageAgentOverrides: stageAgents.overrides,
    stageModelPoolOverrides: stageModelPools.overrides,
    ...(stageAgents.ambiguousLegacy ? { ambiguousStageAgentOverrides: stageAgents.ambiguousLegacy } : {}),
    ...(stageModelPools.ambiguousLegacy ? { ambiguousStageModelPoolOverrides: stageModelPools.ambiguousLegacy } : {})
  };
}

async function autonomyState(root: string, runs: Awaited<ReturnType<typeof listAllRuns>>,
  projects: Awaited<ReturnType<typeof listProjects>>, reviews: Awaited<ReturnType<typeof listJobReviews>>) {
  const [jobs, ...projectJobs] = await Promise.all([
    listAutonomyJobs(root),
    ...projects.map(async project => (await listProjectJobs(root, project.id)).map(job => ({
      ...job, scope: "project" as const, scopeId: project.id, scopeLabel: project.name
    })))
  ] as const);
  const scoped = [...jobs.map(job => ({ ...job, scope: "harness" as const })), ...projectJobs.flat()];
  return attachAutonomyJobRuntime(root, scoped, runs, reviews);
}

export function loadStateSnapshot(options: ServerOptions, domains: readonly StateDomain[]) {
  return withPreparedRepository(options.root, () => readSnapshot(options, domains));
}

async function readSnapshot(options: ServerOptions, domains: readonly StateDomain[]) {
  const { root } = options;
  const has = (domain: StateDomain) => domains.includes(domain);
  const autonomy = has("runs") || has("autonomy");
  const registry = has("chrome") || has("settings");
  const [tasks, runs, projects, memoryPages, intakeSession, connectors, settings] = await Promise.all([
    has("tasks") && listTasks(root),
    autonomy && listAllRuns(root),
    (registry || autonomy) && listProjects(root),
    has("memory") && listAllMemoryPages(root),
    has("intake") && getIntakeSession(root),
    has("connectors") && loadConnectorsState(root),
    has("settings") && settingsState(options)
  ]);
  const jobReviews = autonomy || tasks ? await listJobReviews(root) : [];
  return {
    ...(tasks && { tasks, activityThresholds: settings ? settings.activityThresholds : (await readStoredSettings(root)).activityThresholds }),
    ...(tasks && jobReviews.length > 0 && { jobReviews }),
    ...(has("runs") && { runs }),
    ...(runs && projects && { autonomyJobs: await autonomyState(root, runs, projects, jobReviews) }),
    ...(registry && { projects }),
    ...(memoryPages && { memoryPages }),
    ...(intakeSession && { intakeSession }),
    ...(connectors && { connectors }),
    ...(has("chrome") || has("tasks") ? {
      inflightTaskIds: listInflightTaskIds(),
      interactiveSessions: listInteractiveWaits()
    } : {}),
    ...settings
  };
}
