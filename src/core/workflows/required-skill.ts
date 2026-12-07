import { readSkill, skillRevision } from "../catalog/skills-catalog.ts";
import type { WorkflowStep } from "./types.ts";

const WORKFLOW_GUIDANCE: Readonly<Record<string, string>> = {
  "debug-prior-runs": "Read the ticket and list its prior runs. Start with the relevant summary and read its log or prompt when needed.",
  "technical-investigation": "Use the requested artifact format. Cover the affected entry points, risks, and verification. Route unrelated follow-ups to tech debt capture."
};

/** Load the one skill bound to this step, or fail before the agent starts. */
export async function loadRequiredSkillSection(root: string, step: WorkflowStep) {
  if (!step.skill) return undefined;
  const skill = await readSkill(root, step.skill);
  const guidance = Object.hasOwn(WORKFLOW_GUIDANCE, step.skill) ? WORKFLOW_GUIDANCE[step.skill] : undefined;
  const contract = guidance ? `\n\n## Mission Control workflow\n\n${guidance}` : "";
  return { section: `## Required skill: ${step.skill}\n\n${skill.content}${contract}`, revision: skillRevision(skill) };
}
