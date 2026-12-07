import type { WorkflowDefinition } from "./types.ts";

export function workflowPreference<T>(workflow: WorkflowDefinition, lookup: (id: string) => T | undefined): T | undefined {
  return lookup(workflow.id) ?? (workflow.supersedes ? lookup(workflow.supersedes) : undefined);
}

export function legacyStageOwners(workflows: Map<string, WorkflowDefinition>): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const workflow of workflows.values()) {
    const previous = workflow.supersedes ? workflows.get(workflow.supersedes) : undefined;
    for (const stepId of Object.keys(workflow.steps)) {
      const current = owners.get(stepId) ?? new Set<string>();
      current.add(previous?.steps[stepId] ? previous.id : workflow.id);
      owners.set(stepId, current);
    }
  }
  return owners;
}
