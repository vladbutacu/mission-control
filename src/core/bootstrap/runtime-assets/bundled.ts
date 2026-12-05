import { readFile } from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { hashBody } from "../../inventory/hash.ts";
import { readDefaultSkill } from "../../catalog/default-skills.ts";
import { containedPath } from "../../paths/contained.ts";
import { bundledWorkflowsDir } from "../../workflows/paths.ts";
import {
  BUNDLED_WORKFLOW_IDS,
  type WorkflowDefinition
} from "../../workflows/types.ts";
import { validateWorkflow } from "../../workflows/validate.ts";

export function workflowCanonicalText(definition: WorkflowDefinition): string {
  return stringifyYaml(definition, { sortMapEntries: true }).trim();
}

export async function workflowBundledHash(text: string): Promise<string> {
  const definition = validateWorkflow(parseYaml(text));
  return hashBody(workflowCanonicalText(definition));
}

export async function readBundledWorkflowText(workflowId: string): Promise<string> {
  const file = containedPath(bundledWorkflowsDir(), `${workflowId}.yml`);
  if (!file) {
    throw new Error(`Invalid workflow id: ${workflowId}`);
  }
  return readFile(file, "utf8");
}

export async function readBundledWorkflowHash(workflowId: string): Promise<string> {
  return workflowBundledHash(await readBundledWorkflowText(workflowId));
}

/** Packaged replacement for a legacy local skill, used only by the operator's diff/reset actions. */
export async function readBundledSkillBody(root: string, skillId: string): Promise<string | null> {
  const skill = await readDefaultSkill(root, skillId).catch(() => null);
  return skill?.source === "mission-control" ? skill.document : skill?.content ?? null;
}

export function bundledSkillHash(body: string): string {
  return hashBody(body);
}

export async function readBundledSkillHash(root: string, skillId: string): Promise<string | null> {
  const body = await readBundledSkillBody(root, skillId);
  return body ? bundledSkillHash(body) : null;
}

export function listBundledWorkflowIds(): readonly string[] {
  return BUNDLED_WORKFLOW_IDS;
}
