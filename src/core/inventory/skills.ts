import { readdir } from "node:fs/promises";
import path from "node:path";
import { agentKitInstallation, agentKitNames } from "../catalog/agentkit.ts";
import { defaultSkillNames, readDefaultSkill } from "../catalog/default-skills.ts";
import { readSkill } from "../catalog/skills-catalog.ts";
import { hashBody } from "./hash.ts";
import type { SkillAsset, SkillBodySource } from "./types.ts";

export async function inventorySkills(root: string, referencedSkillIds: string[]) {
  const release = await agentKitInstallation(root);
  const pluginIds = release ? await agentKitNames(release) : [];
  const localIds = (await readdir(path.join(root, "skills")).catch(() => [])).filter(id => /^[a-z][a-z0-9-]*$/.test(id));
  const ids = [...new Set([...defaultSkillNames, ...localIds, ...referencedSkillIds, ...pluginIds])].sort();
  const skills: SkillAsset[] = [];
  const contradictorySkillBodies: Array<{ skill: string; sources: SkillBodySource[] }> = [];
  for (const id of ids) {
    const body = await readSkill(root, id).catch(() => null);
    const base = {id, packaged: false, seeded: false};
    if (!body) {
      skills.push({...base, status: "invalid-reference", runtime: false});
    } else if (body.source === "agentkit") {
      skills.push({...base, status: "unchanged", runtime: false, pluginVersion: body.version, bodyHash: hashBody(body.content)});
    } else if (body.source === "mission-control") {
      skills.push({...base, packaged: true, status: "unchanged", runtime: false, bodyHash: hashBody(body.content)});
    } else {
      const replacement = defaultSkillNames.includes(id) ? await readDefaultSkill(root, id).catch(() => null) : null;
      const bodyHash = hashBody(body.content);
      const releaseHash = replacement ? hashBody(replacement.content) : null;
      const status = !releaseHash ? "runtime-only" : releaseHash === bodyHash ? "unchanged" : "runtime-customized";
      skills.push({...base, status, runtime: true, bodyHash});
      if (releaseHash && releaseHash !== bodyHash) {
        contradictorySkillBodies.push({skill: id, sources: [{source: "runtime", bodyHash}, {source: replacement?.source === "agentkit" ? "agentkit" : "packaged", bodyHash: releaseHash}]});
      }
    }
  }
  return { skills, contradictorySkillBodies };
}

export function missingSkillPackaging(
  referencedSkillIds: string[],
  skills: SkillAsset[]
): string[] {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  return referencedSkillIds.filter((skillId) => {
    const skill = byId.get(skillId);
    if (!skill) return true;
    if (skill.status === "invalid-reference") return true;
    return !skill.packaged && !skill.runtime && !skill.pluginVersion;
  });
}
