import { readSkill, skillRevision, skillView } from "./skills-catalog.ts";
import { recordSkillRead } from "../tasks/runs.ts";

export class SkillSizeLimitError extends Error {}

export async function readSkillForRun(root: string, name: string, run?: { runId: string; projectId?: string }, maxChars?: number) {
  const skill = await readSkill(root, name);
  if (maxChars !== undefined && skill.content.length > maxChars) throw new SkillSizeLimitError("Skill too large to deliver in this turn.");
  if (run) await recordSkillRead(root, run.runId, run.projectId, skillRevision(skill));
  return skillView(skill);
}
