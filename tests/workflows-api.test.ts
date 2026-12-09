import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask } from "../src/core/tasks/tasks.ts";
import {
  applyWorkflowRoutingMigration,
  previewWorkflowRoutingMigration
} from "../src/core/bootstrap/runtime-assets/routing-conversion.ts";
import type { WorkflowDefinition } from "../src/core/workflows/index.ts";
import { serializeWorkflow, workflowFilePath } from "../src/core/workflows/index.ts";
import { resetWorkflowCache } from "../src/core/workflows/index.ts";
import { startServer, stopServer } from "./helpers/server.ts";

function buildWorkflow(id: string): WorkflowDefinition {
  return {
    id,
    name: id,
    initial: "do",
    defaults: { author: "claude", reviewer: "codex", effort: "medium" },
    steps: {
      do: {
        id: "do",
        kind: "agent_turn",
        agent: "author",
        effort: "high",
        approval: "required",
        next: "done"
      },
      done: { id: "done", kind: "terminal", agent: "none", approval: "none" }
    }
  };
}

describe("workflows api", () => {
  let root: string;
  let server: http.Server;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-workflows-api-"));
    resetWorkflowCache();
    await ensureHarnessRepository(root);
    server = await startServer({ root });
  });

  afterEach(async () => {
    resetWorkflowCache();
    await stopServer(server);
    await rm(root, { recursive: true, force: true });
  });

  it("lists seeded workflows with automatic provider defaults", async () => {
    const res = await request(server).get("/api/workflows");
    expect(res.status).toBe(200);
    const ids = (res.body as WorkflowDefinition[]).map((w) => w.id);
    expect(ids).toContain("code-feature");
    expect(ids).toContain("bugfix");
    const bugfix = (res.body as Array<{ id: string; defaults: { author: string } }>).find((w) => w.id === "bugfix");
    expect(bugfix?.defaults.author).toBe("auto");
  });

  it("returns a full definition by id and 404 for unknown", async () => {
    const ok = await request(server).get("/api/workflows/code-feature");
    expect(ok.status).toBe(200);
    expect(ok.body.id).toBe("code-feature");
    expect(ok.body.defaults.author).toBe("auto");

    const missing = await request(server).get("/api/workflows/does-not-exist");
    expect(missing.status).toBe(404);
  });

  it("creates a new workflow, persists it to YAML, and rejects duplicate ids", async () => {
    const created = await request(server).post("/api/workflows").send(buildWorkflow("my-flow"));
    expect(created.status).toBe(201);
    expect(created.body.id).toBe("my-flow");

    const onDisk = await readFile(workflowFilePath(root, "my-flow"), "utf8");
    expect(onDisk).toContain("id: my-flow");

    const fetched = await request(server).get("/api/workflows/my-flow");
    expect(fetched.status).toBe(200);

    const duplicate = await request(server).post("/api/workflows").send(buildWorkflow("code-feature"));
    expect(duplicate.status).toBe(409);
  });

  it("rejects an invalid workflow without writing a file", async () => {
    const invalid = buildWorkflow("bad-flow");
    (invalid.steps["do"] as { kind: string }).kind = "bogus";
    const res = await request(server).post("/api/workflows").send(invalid);
    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
    await expect(readFile(workflowFilePath(root, "bad-flow"), "utf8")).rejects.toThrow();
  });

  it("rejects workflow ids that could escape the workflow directory", async () => {
    const unsafeId = "../outside";
    const outsideFile = path.join(root, "outside.yml");
    const outsideSource = serializeWorkflow(buildWorkflow("outside"));
    await writeFile(outsideFile, outsideSource, "utf8");
    const etag = `"${createHash("sha256").update(outsideSource, "utf8").digest("hex")}"`;

    const created = await request(server).post("/api/workflows").send(buildWorkflow(unsafeId));
    const fetched = await request(server).get("/api/workflows/%2E%2E%2Foutside");
    const deleted = await request(server)
      .delete("/api/workflows/%2E%2E%2Foutside")
      .set("If-Match", etag);

    expect(created.status).toBe(400);
    expect(fetched.status).toBe(400);
    expect(deleted.status).toBe(400);
    await expect(readFile(outsideFile, "utf8")).resolves.toBe(outsideSource);
  });

  it("updates an existing workflow and invalidates the cache", async () => {
    await request(server).post("/api/workflows").send(buildWorkflow("editable"));
    const opened = await request(server).get("/api/workflows/editable");

    const updated = buildWorkflow("editable");
    updated.name = "Edited Name";
    const res = await request(server)
      .put("/api/workflows/editable")
      .set("If-Match", opened.headers["etag"]!)
      .send(updated);
    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Edited Name");

    // Cache must have been reset so the next read reflects the new name.
    const reread = await request(server).get("/api/workflows/editable");
    expect(reread.body.name).toBe("Edited Name");

    const missing = await request(server)
      .put("/api/workflows/never-existed")
      .send(buildWorkflow("never-existed"));
    expect(missing.status).toBe(404);
  });

  it("deletes a workflow but protects the default workflow", async () => {
    await request(server).post("/api/workflows").send(buildWorkflow("deletable"));
    const opened = await request(server).get("/api/workflows/deletable");

    const removed = await request(server)
      .delete("/api/workflows/deletable")
      .set("If-Match", opened.headers["etag"]!);
    expect(removed.status).toBe(204);
    const after = await request(server).get("/api/workflows/deletable");
    expect(after.status).toBe(404);

    const protectDefault = await request(server).delete("/api/workflows/code-feature");
    expect(protectDefault.status).toBe(400);
  });

  it("preserves the plan review topology of a workflow with a pinned task", async () => {
    const url = "/api/workflows/code-feature-v2";
    await createTask(root, {
      title: "Existing feature", description: "Keep the workflow version.", source: "manual", workflowId: "code-feature-v2"
    }, { exactWorkflow: true });
    const current = await request(server).get(url).expect(200);
    const successor = await request(server).get("/api/workflows/code-feature-v3").expect(200);
    const updated = { ...successor.body, id: "code-feature-v2", supersedes: "code-feature" };
    await request(server).put(url).set("If-Match", current.headers["etag"]!).send(updated).expect(409);
    expect((await request(server).get(url).expect(200)).body.planReview.reviewStepId).toBeUndefined();
  });

  it("rejects editor updates and deletes from an older workflow revision", async () => {
    await request(server).post("/api/workflows").send(buildWorkflow("stale-editor"));
    const opened = await request(server).get("/api/workflows/stale-editor");
    const file = workflowFilePath(root, "stale-editor");
    const currentText = await readFile(file, "utf8");
    await writeFile(file, currentText.replace("name: stale-editor", "name: external edit"), "utf8");

    const staleUpdate = await request(server)
      .put("/api/workflows/stale-editor")
      .set("If-Match", opened.headers["etag"]!)
      .send(buildWorkflow("stale-editor"));
    expect(staleUpdate.status).toBe(412);
    expect(await readFile(file, "utf8")).toContain("name: external edit");

    const staleDelete = await request(server)
      .delete("/api/workflows/stale-editor")
      .set("If-Match", opened.headers["etag"]!);
    expect(staleDelete.status).toBe(412);
    expect(await readFile(file, "utf8")).toContain("name: external edit");
  });

  it("serializes an editor save behind routing conversion and rejects its stale revision", async () => {
    await request(server).post("/api/workflows").send(buildWorkflow("routing-race"));
    const opened = await request(server).get("/api/workflows/routing-race");
    const preview = await previewWorkflowRoutingMigration(root, ["routing-race"]);
    const entry = preview.workflows[0]!;
    let releaseConversion!: () => void;
    let conversionEntered!: () => void;
    const conversionGate = new Promise<void>((resolve) => { releaseConversion = resolve; });
    const conversionStarted = new Promise<void>((resolve) => { conversionEntered = resolve; });

    const conversion = applyWorkflowRoutingMigration(root, [{
      workflowId: entry.workflowId,
      sourceHash: entry.sourceHash,
      paths: entry.changes.map((change) => change.path)
    }], {
      atomicReplaceText: async (file, content) => {
        await writeFile(file, content, "utf8");
        conversionEntered();
        await conversionGate;
      }
    });
    await conversionStarted;

    const staleDraft = buildWorkflow("routing-race");
    staleDraft.name = "Editor draft from old revision";
    let updateFinished = false;
    const update = request(server)
      .put("/api/workflows/routing-race")
      .set("If-Match", opened.headers["etag"]!)
      .send(staleDraft)
      .then((response) => {
        updateFinished = true;
        return response;
      });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(updateFinished).toBe(false);
    releaseConversion();
    await conversion;

    const response = await update;
    expect(response.status).toBe(412);
    const current = await readFile(workflowFilePath(root, "routing-race"), "utf8");
    expect(current).toContain("author: auto");
    expect(current).toContain("reviewer: auto");
    expect(current).not.toContain("Editor draft from old revision");
  });

  it("requires a workflow revision for editor updates and deletes", async () => {
    await request(server).post("/api/workflows").send(buildWorkflow("revision-required"));

    const updated = await request(server)
      .put("/api/workflows/revision-required")
      .send(buildWorkflow("revision-required"));
    expect(updated.status).toBe(428);

    const deleted = await request(server).delete("/api/workflows/revision-required");
    expect(deleted.status).toBe(428);
  });

  it("dry-runs validation without writing", async () => {
    const valid = await request(server).post("/api/workflows/validate").send(buildWorkflow("preview"));
    expect(valid.status).toBe(200);
    expect(valid.body).toHaveProperty("valid", true);
    await expect(readFile(workflowFilePath(root, "preview"), "utf8")).rejects.toThrow();

    const bad = buildWorkflow("preview");
    (bad.steps["do"] as { kind: string }).kind = "nope";
    const invalid = await request(server).post("/api/workflows/validate").send(bad);
    expect(invalid.status).toBe(400);
    expect(invalid.body).toHaveProperty("valid", false);
  });

  it("round-trips a definition through serialize and parse", async () => {
    const def = buildWorkflow("yaml-toggle");
    const ser = await request(server).post("/api/workflows/serialize").send(def);
    expect(ser.status).toBe(200);
    expect(ser.body.yaml).toContain("id: yaml-toggle");

    const parsed = await request(server)
      .post("/api/workflows/parse")
      .send({ yaml: ser.body.yaml as string });
    expect(parsed.status).toBe(200);
    expect(parsed.body.workflow).toMatchObject({ id: "yaml-toggle" });

    const broken = await request(server).post("/api/workflows/parse").send({ yaml: "id: x\nsteps: {}\n" });
    expect(broken.status).toBe(400);
    expect(broken.body).toHaveProperty("error");
  });
});
