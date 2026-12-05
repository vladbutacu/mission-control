import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { agentKitInstallation, agentKitNames, agentKitReferences, parseAgentKitId } from "../catalog/agentkit.ts";
import { defaultSkillNames } from "../catalog/default-skills.ts";
import { readSkill, skillRevision } from "../catalog/skills-catalog.ts";
import { referencedSkillIds } from "../workflows/skill-validation.ts";
import { validateWorkflow } from "../workflows/validate.ts";

export class ComparisonConflict extends Error {}

async function snapshotSkill(root: string, skill: Awaited<ReturnType<typeof readSkill>>) {
  const references = skill.source === "agentkit" ? await agentKitReferences(root, skill.sourceId) : [];
  return { ...skill, revision: skillRevision(skill), references };
}

async function snapshotSkills(root: string, ids: string[]) {
  const skills = await Promise.all([...new Set(ids)].sort().map(async id => {
    const skill = await readSkill(root, id).catch(() => { throw new ComparisonConflict(`Skill unavailable: ${id}.`); });
    return snapshotSkill(root, skill);
  }));
  const installation = await agentKitInstallation(root);
  // The run can read packaged operations and release references on demand.
  const captured = new Set(skills.map(skill => skill.name));
  const names = [...defaultSkillNames, ...(installation ? await agentKitNames(installation) : [])];
  const remaining = names.filter(name => !captured.has(name));
  const optional = await Promise.all(remaining.map(name => readSkill(root, name).catch(() => null)));
  skills.push(...await Promise.all(optional.filter(skill => skill !== null).map(skill => snapshotSkill(root, skill))));
  return skills;
}

export async function readReviewSnapshot(root: string, planningSkill?: string) {
  const files = (await readdir(path.join(root, "workflows"))).filter(file => /^code-feature\.ya?ml$/.test(file));
  if (files.length !== 1) throw new ComparisonConflict("The comparison requires exactly one Code Feature workflow file.");
  const targetPath = path.join("workflows", files[0]!);
  const workflowText = await readFile(path.join(root, targetPath), "utf8");
  const workflow = validateWorkflow(parse(workflowText));
  if (planningSkill?.startsWith("agentkit:")) {
    try { parseAgentKitId(planningSkill); } catch { throw new ComparisonConflict("Select a catalog skill."); }
  } else if (planningSkill && !/^[a-z][a-z0-9-]*$/.test(planningSkill)) {
    throw new ComparisonConflict("Select a catalog skill.");
  }
  if (planningSkill && (!workflow.steps["plan"]?.skill || workflow.steps["plan"].skill === planningSkill)) {
    throw new ComparisonConflict("Select a skill different from the current Code Feature planning skill.");
  }
  const ids = [...new Set([...referencedSkillIds(workflow), ...(planningSkill ? [planningSkill] : [])])].sort();
  const skills = await snapshotSkills(root, ids);
  const fingerprint = createHash("sha256").update(JSON.stringify([targetPath, workflowText, skills, planningSkill])).digest("hex");
  return { targetPath, workflowText, skills, fingerprint, planningSkill, baselinePlanningSkill: workflow.steps["plan"]?.skill };
}

export type ReviewSnapshot = Awaited<ReturnType<typeof readReviewSnapshot>>;

export async function assertReviewSnapshot(root: string, fingerprint: string, planningSkill?: string): Promise<void> {
  const snapshot = await readReviewSnapshot(root, planningSkill).catch(() => undefined);
  if (snapshot?.fingerprint !== fingerprint) {
    throw new ComparisonConflict("The workflow or a referenced skill changed. Reject the old proposal and run a new comparison.");
  }
}
