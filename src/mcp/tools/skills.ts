import { readSkillForRun } from "../../core/catalog/run-skills.ts";
import { listSkills } from "../../core/catalog/skills-catalog.ts";
import type { McpToolModule } from "../types.ts";
import { asText } from "../types.ts";

export const skillTools: McpToolModule = {
  definitions: [
    {
      name: "list_skills",
      description: "List approved harness skills with their one-sentence descriptions.",
      inputSchema: { type: "object", properties: {} }
    },
    {
      name: "read_skill",
      description: "Read a catalog skill or a named AgentKit Markdown reference.",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }
    }
  ],
  handlers: {
    list_skills: async (ctx) => asText(await listSkills(ctx.root)),
    read_skill: async (ctx, args) => asText(await readSkillForRun(ctx.root, String(args["name"]).trim(), ctx))
  }
};