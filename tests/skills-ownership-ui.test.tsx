import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { SkillDetail } from "../src/ui/features/skills/detail.tsx";
import type { SkillSummary } from "../src/ui/features/skills/list.tsx";

vi.mock("../src/ui/app/router.ts", () => ({ navigate: vi.fn() }));

function renderSkill(skill: SkillSummary) {
  return renderToString(h(SkillDetail, {
    selection: { kind: "skill", name: skill.name },
    skill,
    loaded: { status: "ready", data: { name: skill.name, content: "Body" }, error: null, retry: vi.fn(), setData: vi.fn() },
    onRetry: vi.fn()
  }));
}

it("shows who supplies a skill, its external practice when present, and which text can be edited", () => {
  const operation = { name: "add-agent-cli", category: "platform" as const, description: "", source: "mission-control" as const, version: "0.16.0" };
  const shared = "agentkit:engineering/references/verification.md";
  expect(renderSkill(operation)).toContain("Mission Control 0.16.0 · read-only");
  const mixed = renderSkill({ ...operation, name: "pr-driven-execution", practice: shared, practiceVersion: "0.24.0" });
  expect(mixed).toContain(shared);
  expect(mixed).toContain("AgentKit 0.24.0");
  expect(mixed).not.toContain("Click the text to edit");
  const portable = renderSkill({ ...operation, name: "content-production", source: "agentkit", sourceId: "agentkit:writing/references/prose.md", version: "0.24.0" });
  expect(portable).toContain("AgentKit 0.24.0 · read-only");
  expect(portable).toContain("agentkit:writing/references/prose.md");
  expect(renderSkill({ ...operation, source: "harness" })).toContain("Click to edit");
});
