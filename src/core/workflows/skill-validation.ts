import { readSkill } from "../catalog/skills-catalog.ts";
import type { WorkflowDefinition, WorkflowStep } from "./types.ts";

export function referencedSkillIds(workflow: WorkflowDefinition): string[] {
  return [
    ...new Set(
      Object.values(workflow.steps)
        .map((step) => step.skill)
        .filter((skill): skill is string => Boolean(skill))
    )
  ].sort();
}

export async function findMissingWorkflowSkillReferences(
  root: string,
  workflow: WorkflowDefinition
): Promise<string[]> {
  const skillIds = referencedSkillIds(workflow);
  if (skillIds.length === 0) return [];
  const resolved = await Promise.all(skillIds.map(id => readSkill(root, id).then(() => null, () => id)));
  return resolved.filter(id => id !== null);
}

export async function assertWorkflowSkillReferences(
  root: string,
  workflow: WorkflowDefinition
): Promise<void> {
  const missing = await findMissingWorkflowSkillReferences(root, workflow);
  if (missing.length > 0) {
    throw new Error(
      `Workflow "${workflow.id}" references unknown skill(s): ${missing.join(", ")}`
    );
  }
}

export async function stepSkillReferenceError(
  root: string,
  step: WorkflowStep
): Promise<string | null> {
  if (!step.skill) return null;
  if (await readSkill(root, step.skill).then(() => true, () => false)) return null;
  return `Workflow step "${step.id}" references unknown skill "${step.skill}". Install the compatible AgentKit release or select a local skill.`;
}
