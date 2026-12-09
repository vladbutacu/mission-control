import type { WorkflowDefinition } from "./types.ts";

export function workflowPreference<T>(workflow: WorkflowDefinition, lookup: (id: string) => T | undefined): T | undefined {
  for (const id of [workflow.id, ...ancestorIds(workflow)]) {
    const preference = lookup(id);
    if (preference != null) return preference;
  }
  return undefined;
}

function ancestorIds(workflow: WorkflowDefinition): string[] {
  return workflow.ancestors ?? (workflow.supersedes ? [workflow.supersedes] : []);
}

export function workflowFamilyId(workflow: WorkflowDefinition): string {
  return ancestorIds(workflow).at(-1) ?? workflow.id;
}

export function legacyStageOwners(workflows: Map<string, WorkflowDefinition>): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const workflow of workflows.values()) {
    const previous = [...ancestorIds(workflow)].reverse();
    for (const stepId of Object.keys(workflow.steps)) {
      const current = owners.get(stepId) ?? new Set<string>();
      current.add(previous.find((id) => workflows.get(id)?.steps[stepId]) ?? workflow.id);
      owners.set(stepId, current);
    }
  }
  return owners;
}
