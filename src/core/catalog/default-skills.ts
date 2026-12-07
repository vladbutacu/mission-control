import { readFile } from "node:fs/promises";
import path from "node:path";
import { readPackageMeta } from "../system/version.ts";
import { packageRoot } from "../inventory/paths.ts";
import { readAgentKitSkill } from "./agentkit.ts";

export { defaultSkillNames, agentKitBinding } from "./skill-bindings.ts";
import { operations, portable } from "./skill-bindings.ts";

export async function readDefaultSkill(root: string, name: string) {
  if (Object.hasOwn(portable, name)) return { ...await readAgentKitSkill(root, portable[name]!), name };
  if (!Object.hasOwn(operations, name)) throw new Error(`Skill unavailable: ${name}.`);
  const [document, metadata] = await Promise.all([
    readFile(path.join(packageRoot(), "skills", name, "SKILL.md"), "utf8"), readPackageMeta(packageRoot())
  ]);
  return { name, source: "mission-control" as const, document, content: document, ...(metadata.version ? { version: metadata.version } : {}) };
}
