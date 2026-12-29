import { createHash } from "node:crypto";
import type { LearningReport } from "./execution-learning.ts";

export type LearningRecommendation = {
  kind: "skill" | "workflow"; targetPath: string; runIds: string[]; fingerprint: string; rationale: string; content: string;
};

export function learningRecommendations(report: LearningReport): LearningRecommendation[] {
  return report.patterns.flatMap(pattern => {
    const { cohort, category, runIds, taskIds, controlTaskIds, skill } = pattern;
    if (taskIds.length < 2 || controlTaskIds.length < 2 || Object.values(cohort).includes("Unknown")) return [];
    const validName = (name: string) => /^[a-z0-9][a-z0-9-]{0,80}$/.test(name);
    const useSkill = skill && validName(skill) && !["provider", "timeout"].includes(category);
    if (!useSkill && !validName(cohort.workflow)) return [];
    const kind = useSkill ? "skill" as const : "workflow" as const;
    const targetPath = useSkill ? `skills/${skill}/SKILL.md` : `workflows/${cohort.workflow}.yml`;
    const fingerprint = createHash("sha256").update(JSON.stringify([cohort, category, targetPath])).digest("hex");
    const rationale = `Matched tasks with ${category} failures: ${taskIds.length}. Successful controls: ${controlTaskIds.length}. Evidence runs: ${[...runIds, ...pattern.controlRunIds].join(", ")}.`;
    const content = useSkill
      ? `Review the ${skill} instructions for the recurring ${category} failure. Propose a targeted correction after inspecting the linked runs.`
      : `Review routing and verification for ${cohort.workflow} with ${cohort.model} at ${cohort.effort} effort. Compare the linked failures with successful runs before changing routing.`;
    return [{ kind, targetPath, runIds, fingerprint, rationale, content }];
  });
}
