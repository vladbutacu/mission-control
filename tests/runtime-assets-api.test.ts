import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { readRuntimeAssetsManifest } from "../src/core/bootstrap/runtime-assets/index.ts";
import { workflowFilePath, resetWorkflowCache } from "../src/core/workflows/cache.ts";
import { bundledWorkflowsDir } from "../src/core/workflows/paths.ts";
import { createServer } from "../src/server/app.ts";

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

describe("runtime assets API", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-runtime-assets-api-"));
    resetWorkflowCache();
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    resetWorkflowCache();
    await rm(root, { recursive: true, force: true });
  });

  it("lists pending review assets and supports keep/reset", async () => {
    const bundled = await readFile(path.join(bundledWorkflowsDir(), "bugfix.yml"), "utf8");
    const customized = bundled.replace("name: Bugfix", "name: Operator Bugfix");
    await writeFile(workflowFilePath(root, "bugfix"), customized, "utf8");
    const manifest = await readRuntimeAssetsManifest(root);
    delete manifest.workflows["bugfix"];
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );
    resetWorkflowCache();

    const app = createServer({ root, testMode: true });
    const listed = await request(app).get("/api/runtime-assets").expect(200);
    expect(listed.body.migration.pendingReview.workflows).toContain("bugfix");

    const diff = await request(app).get("/api/runtime-assets/workflow/bugfix/diff").expect(200);
    expect(diff.body.runtimeBody).toContain("Operator Bugfix");
    expect(diff.body.bundledBody).toContain("name: Bugfix");

    await request(app).post("/api/runtime-assets/workflow/bugfix/keep").expect(200);
    const afterKeep = await request(app).get("/api/runtime-assets").expect(200);
    expect(afterKeep.body.migration.pendingReview.workflows).not.toContain("bugfix");

    await request(app).post("/api/runtime-assets/workflow/bugfix/reset").expect(200);
    expect(await readFile(workflowFilePath(root, "bugfix"), "utf8")).toContain("name: Bugfix");
  });

  it("previews and explicitly applies selected provider-to-role conversions", async () => {
    const file = workflowFilePath(root, "api-flow");
    const before = legacyWorkflow("api-flow");
    await writeFile(file, before, "utf8");
    const app = createServer({ root, testMode: true });
    const preview = await request(app)
      .post("/api/runtime-assets/workflow-routing/preview")
      .send({ workflowIds: ["api-flow"] })
      .expect(200);
    const workflow = preview.body.workflows[0] as {
      workflowId: string;
      sourceHash: string;
      changes: Array<{ path: string; from: string; to: string }>;
    };
    expect(workflow.workflowId).toBe("api-flow");
    expect(workflow.changes.length).toBeGreaterThan(0);

    const selected = workflow.changes[0]!;
    const applied = await request(app)
      .post("/api/runtime-assets/workflow-routing/apply")
      .send({ workflows: [{ workflowId: "api-flow", sourceHash: workflow.sourceHash, paths: [selected.path] }] })
      .expect(200);
    expect(applied.body.converted).toEqual([{ workflowId: "api-flow", paths: [selected.path] }]);
    const after = await readFile(file, "utf8");
    expect(after).toContain(`agent: ${selected.to}`);
    expect(after).not.toBe(before);
  });

  it("rejects a stale workflow preview without changing any selected file", async () => {
    const file = workflowFilePath(root, "stale-flow");
    const before = legacyWorkflow("stale-flow");
    await writeFile(file, before, "utf8");
    const app = createServer({ root, testMode: true });
    const preview = await request(app)
      .post("/api/runtime-assets/workflow-routing/preview")
      .send({ workflowIds: ["stale-flow"] })
      .expect(200);
    const workflow = preview.body.workflows[0] as {
      workflowId: string;
      sourceHash: string;
      changes: Array<{ path: string }>;
    };
    await writeFile(file, `${before}# changed after preview\n`, "utf8");

    const response = await request(app)
      .post("/api/runtime-assets/workflow-routing/apply")
      .send({ workflows: [{ workflowId: workflow.workflowId, sourceHash: workflow.sourceHash, paths: [workflow.changes[0]!.path] }] })
      .expect(409);

    expect(response.body.staleWorkflowIds).toEqual(["stale-flow"]);
    expect(await readFile(file, "utf8")).toBe(`${before}# changed after preview\n`);
  });
});
