import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Existing workflow IDs and operator playbooks must stay usable with a compatible release.
export const workflowSkillIds = [
  "add-agent-cli", "code-review", "content-production", "customer-support-triage", "data-analysis",
  "debug-prior-runs", "frontend-qa", "harness-checks", "harness-memory", "harness-quality",
  "harness-skill-author", "harness-turn-loop", "incident-response", "infrastructure-change",
  "operator-handoff", "pr-driven-execution", "product-discovery", "proposal-first", "release-readiness",
  "seo-growth", "tech-debt-capture", "technical-investigation"
];

export async function writeAgentKitFixture(directory: string): Promise<void> {
  const manifest = { name: "agentkit", version: "0.0.0-fixture", skills: "./skills/" };
  await mkdir(path.join(directory, ".codex-plugin"), { recursive: true });
  await writeFile(path.join(directory, ".codex-plugin/plugin.json"), JSON.stringify(manifest));
  const domains: Record<string, string[]> = {
    design: ["product-discovery", "codebase-design"], engineering: ["code-review", "verification", "debugging", "incident-response", "release-readiness", "infrastructure-change"],
    writing: ["prose", "support-triage", "writing-for-agents"], frontend: ["qa-gates", "search-discovery"], inquiry: ["data-analysis"]
  };
  await Promise.all(Object.entries(domains).map(async ([id, leaves]) => {
    const dir = path.join(directory, "skills", id);
    await mkdir(path.join(dir, "references"), { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Fixture for ${id}.\n---\n\n# ${id}\n`);
    for (const leaf of leaves) await writeFile(path.join(dir, "references", leaf + ".md"), `# ${leaf}\n\nSynthetic ${id} practice.\n`);
  }));
}
