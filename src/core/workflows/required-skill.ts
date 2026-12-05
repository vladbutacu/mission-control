import { readSkill, skillRevision } from "../catalog/skills-catalog.ts";
import type { WorkflowStep } from "./types.ts";

/** Load the one skill bound to this step, or fail before the agent starts. */
export async function loadRequiredSkillSection(root: string, step: WorkflowStep) {
  if (!step.skill) return undefined;
  const skill = await readSkill(root, step.skill);
  return { section: `## Required skill: ${step.skill}\n\n${skill.content}`, revision: skillRevision(skill) };
}
