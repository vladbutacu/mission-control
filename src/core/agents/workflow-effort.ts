import { workflowEffortKey } from "./config/preferences.ts";
import { loadHarnessSettings } from "../settings.ts";
import type { HarnessTask } from "../types.ts";
import { effortForRunner, stepSupportsEffort, type WorkflowDefinition } from "../workflows/index.ts";

export async function resolveWorkflowStepEffort(
  root: string,
  workflow: WorkflowDefinition,
  stepId: string,
  task: Pick<HarnessTask, "effort" | "stageEffortOverrides">
) {
  if (!stepSupportsEffort(workflow, stepId)) return undefined;
  const settings = await loadHarnessSettings(root);
  return task.stageEffortOverrides?.[stepId] ?? task.effort ??
    settings.aiPreferences?.[workflowEffortKey(workflow.id, stepId)]?.effort ??
    effortForRunner(workflow, stepId, {}) ?? settings.aiPreferences?.["default"]?.effort;
}
