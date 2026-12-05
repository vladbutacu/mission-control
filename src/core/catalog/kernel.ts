import { readFile } from "node:fs/promises";
import path from "node:path";

import { listSkills } from "./skills-catalog.ts";
import { listFileNames } from "../infra/fs.ts";

async function readIfPresent(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

/**
 * Concatenate every kernel/*.md file (sorted by name) into a single string.
 * Each section is wrapped in a marker comment so the agent can see where
 * each policy comes from. This is the same content the old export step
 * wrote to exports/<tool>/*.md, but pulled fresh per task turn instead of
 * via a separate generated file.
 */
export async function loadKernelText(root: string): Promise<string> {
  const dir = path.join(root, "kernel");
  const names = (await listFileNames(root, dir)).filter((name) => name.endsWith(".md")).sort();
  const parts = await Promise.all(
    names.map(async (name) => {
      const content = (await readIfPresent(path.join(dir, name))).trim();
      if (!content) return "";
      return `<!-- kernel/${name} -->\n${content}\n`;
    })
  );
  return parts.filter(Boolean).join("\n");
}

export async function loadSkillsIndex(root: string): Promise<string> {
  const skills = await listSkills(root);
  if (!skills.length) return "- No approved harness skills yet.";
  const lines = skills.map(({ name, description, source, version }) => {
    const owner = source === "agentkit" ? "AgentKit " + version : source === "mission-control" ? "Mission Control" : "Operator";
    return `- ${name} (${owner}): ${description}`;
  });
  if (skills.some(skill => skill.source === "agentkit")) {
    lines.push('Load AgentKit references with read_skill("agentkit:<domain>/references/<file>.md").');
  }
  return lines.join("\n");
}
