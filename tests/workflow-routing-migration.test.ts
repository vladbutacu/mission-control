import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import {
  applyWorkflowRoutingMigration,
  previewWorkflowRoutingMigration
} from "../src/core/bootstrap/runtime-assets/routing-conversion.ts";
import { workflowFilePath, resetWorkflowCache } from "../src/core/workflows/cache.ts";

function legacyWorkflow(id: string): string {
  return `id: ${id}
name: Legacy ${id}
initial: implement
defaults:
  agents:
    author: claude
    reviewer: codex
steps:
  implement:
    kind: agent_turn
    agent: claude
    approval: none
    next: review
  review:
    kind: review
    agent: codex
    approval: none
    branch:
      approved: done
  done:
    kind: terminal
    agent: none
    approval: none
`;
}

describe("workflow routing migration", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-workflow-routing-migration-"));
    resetWorkflowCache();
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    resetWorkflowCache();
    await rm(root, { recursive: true, force: true });
  });

  it("previews provider-valued stages and pins without changing files or manifest", async () => {
    const file = workflowFilePath(root, "migration-flow");
    const before = legacyWorkflow("migration-flow");
    await writeFile(file, before, "utf8");
    const manifestPath = path.join(root, "data", "state", "runtime-assets-manifest.json");
    const manifestBefore = await readFile(manifestPath, "utf8");
    const agentPins = JSON.stringify({ overrides: { "migration-flow:implement": "claude" } });
    const poolPins = JSON.stringify({ overrides: { "migration-flow:implement": "claude-default" } });
    await writeFile(path.join(root, "data", "state", "stage-agents.json"), JSON.stringify({
      overrides: { "migration-flow:implement": "claude" }
    }));
    await writeFile(path.join(root, "data", "state", "stage-model-pools.json"), poolPins);

    const preview = await previewWorkflowRoutingMigration(root, ["migration-flow"]);

    expect(preview.workflows).toHaveLength(1);
    expect(preview.workflows[0]?.changes).toContainEqual({
      path: "/steps/implement/agent",
      stageId: "implement",
      from: "claude",
      to: "author",
      reason: "author stage"
    });
    expect(preview.workflows[0]?.changes).toContainEqual({
      path: "/defaults/agents/author",
      from: "claude",
      to: "auto",
      reason: "author workflow default"
    });
    expect(preview.workflows[0]?.preservedPins).toContainEqual({
      stageId: "implement",
      agent: "claude",
      modelPoolId: "claude-default"
    });
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await readFile(manifestPath, "utf8")).toBe(manifestBefore);
    expect(await readFile(path.join(root, "data", "state", "stage-agents.json"), "utf8")).toBe(agentPins);
    expect(await readFile(path.join(root, "data", "state", "stage-model-pools.json"), "utf8")).toBe(poolPins);
  });

  it("changes only selected YAML scalar tokens and preserves comments and formatting", async () => {
    const file = workflowFilePath(root, "custom-flow");
    const source = [
      "# operator comment",
      "id: custom-flow",
      'name: "Custom: flow" # keep name comment',
      "initial: inspect",
      "defaults: { agents: { author: claude, reviewer: codex } } # preserve flow style",
      "steps:",
      "  inspect:",
      "    kind: agent_turn",
      "    agent: 'kiro'  # preserve step comment",
      "    objective: \"Keep: spacing\"",
      "    approval: none",
      "    next: review",
      "  review:",
      "    kind: review",
      "    agent: claude",
      "    approval: none",
      "    branch: { approved: done }",
      "  done:",
      "    kind: terminal",
      "    agent: none",
      "    approval: none",
      ""
    ].join("\r\n");
    await writeFile(file, source, "utf8");
    const preview = await previewWorkflowRoutingMigration(root, ["custom-flow"]);
    const workflow = preview.workflows[0]!;
    const converted = await applyWorkflowRoutingMigration(root, [{
      workflowId: "custom-flow",
      sourceHash: workflow.sourceHash,
      paths: ["/steps/inspect/agent"]
    }]);

    expect(converted.converted[0]?.paths).toEqual(["/steps/inspect/agent"]);
    const expected = source.replace("agent: 'kiro'", "agent: author");
    expect(await readFile(file, "utf8")).toBe(expected);
  });

  it("converts an explicitly selected workflow default to automatic routing", async () => {
    const file = workflowFilePath(root, "default-flow");
    const source = legacyWorkflow("default-flow");
    await writeFile(file, source, "utf8");
    const preview = await previewWorkflowRoutingMigration(root, ["default-flow"]);
    const workflow = preview.workflows[0]!;
    const authorDefault = workflow.changes.find((change) => change.path === "/defaults/agents/author")!;

    await applyWorkflowRoutingMigration(root, [{
      workflowId: "default-flow",
      sourceHash: workflow.sourceHash,
      paths: [authorDefault.path]
    }]);

    expect(await readFile(file, "utf8")).toBe(source.replace("author: claude", "author: auto"));
  });

  it("rejects stale batches before writing any selected workflow", async () => {
    const first = workflowFilePath(root, "flow-one");
    const second = workflowFilePath(root, "flow-two");
    const beforeFirst = legacyWorkflow("flow-one");
    const beforeSecond = legacyWorkflow("flow-two");
    await writeFile(first, beforeFirst, "utf8");
    await writeFile(second, beforeSecond, "utf8");
    const preview = await previewWorkflowRoutingMigration(root, ["flow-one", "flow-two"]);
    await writeFile(second, `${beforeSecond}# edited after preview\n`, "utf8");

    await expect(applyWorkflowRoutingMigration(root, preview.workflows.map((workflow) => ({
      workflowId: workflow.workflowId,
      sourceHash: workflow.sourceHash,
      paths: workflow.changes.map((change) => change.path)
    })))).rejects.toMatchObject({ status: 409, staleWorkflowIds: ["flow-two"] });

    expect(await readFile(first, "utf8")).toBe(beforeFirst);
    expect(await readFile(second, "utf8")).toBe(`${beforeSecond}# edited after preview\n`);
  });

  it("does not roll back over an external edit made after a workflow was converted", async () => {
    const first = workflowFilePath(root, "rollback-one");
    const second = workflowFilePath(root, "rollback-two");
    const sourceFirst = legacyWorkflow("rollback-one");
    const sourceSecond = legacyWorkflow("rollback-two");
    await writeFile(first, sourceFirst, "utf8");
    await writeFile(second, sourceSecond, "utf8");
    const preview = await previewWorkflowRoutingMigration(root, ["rollback-one", "rollback-two"]);
    let replaceCalls = 0;
    const externalEdit = `${sourceFirst}# external editor update\n`;

    await expect(applyWorkflowRoutingMigration(
      root,
      preview.workflows.map((workflow) => ({
        workflowId: workflow.workflowId,
        sourceHash: workflow.sourceHash,
        paths: workflow.changes.map((change) => change.path)
      })),
      {
        atomicReplaceText: async (filePath, content) => {
          replaceCalls += 1;
          if (replaceCalls === 1) {
            await writeFile(filePath, content, "utf8");
            await writeFile(filePath, externalEdit, "utf8");
            return;
          }
          throw new Error("simulated later batch write failure");
        }
      }
    )).rejects.toBeInstanceOf(AggregateError);

    expect(replaceCalls).toBe(2);
    expect(await readFile(first, "utf8")).toBe(externalEdit);
    expect(await readFile(second, "utf8")).toBe(sourceSecond);
  });

  it("rejects a selected path after its provider value changed", async () => {
    const file = workflowFilePath(root, "changed-flow");
    const before = legacyWorkflow("changed-flow");
    await writeFile(file, before, "utf8");
    const preview = await previewWorkflowRoutingMigration(root, ["changed-flow"]);
    const change = preview.workflows[0]!.changes[0]!;
    const changed = before.replace(`agent: ${change.from}`, "agent: author");
    await writeFile(file, changed, "utf8");

    await expect(applyWorkflowRoutingMigration(root, [{
      workflowId: "changed-flow",
      sourceHash: preview.workflows[0]!.sourceHash,
      paths: [change.path]
    }])).rejects.toMatchObject({ status: 409 });
    expect(await readFile(file, "utf8")).toBe(changed);
  });
});
