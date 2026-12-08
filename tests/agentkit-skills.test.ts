import request from "supertest";
import * as skillHashHistory from "../src/core/bootstrap/runtime-assets/hash-history.ts";
import { hashBody } from "../src/core/inventory/hash.ts";
import { migrateRuntimeAssets } from "../src/core/bootstrap/runtime-assets/migrate.ts";
import { runtimeAssetBackupDir } from "../src/core/bootstrap/runtime-assets/actions.ts";
import { emptyRuntimeAssetsManifest, writeRuntimeAssetsManifest } from "../src/core/bootstrap/runtime-assets/manifest.ts";
import { loadRequiredSkillSection } from "../src/core/workflows/required-skill.ts";
import { createServer } from "../src/server/app.ts";
import { createRun, listRuns } from "../src/core/tasks/runs.ts";
import { buildEvolutionReviewContext } from "../src/autonomy/evolution-review.ts";
import { readSkillForRun } from "../src/core/catalog/run-skills.ts";
import { skillTools } from "../src/mcp/tools/skills.ts";
import { writeAgentKitFixture } from "./helpers/agentkit-release.ts";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createSkill, listSkills, readSkill, writeSkill } from "../src/core/catalog/skills-catalog.ts";
import { loadSkillsIndex } from "../src/core/catalog/kernel.ts";
import { readReviewSnapshot, assertReviewSnapshot } from "../src/core/baseline/review-source.ts";
import { parseDocument } from "yaml";

import { createTask } from "../src/core/tasks/tasks.ts";
import { runTaskTurn } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";

it("distinguishes Mission Control operations, portable AgentKit practice and a mixed workflow", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-skill-sources-"));
  try {
    await ensureHarnessRepository(root);
    expect(await readSkill(root, "add-agent-cli")).toMatchObject({ source: "mission-control" });
    expect(await readSkill(root, "content-production")).toMatchObject({
      source: "agentkit", sourceId: "agentkit:writing/references/prose.md"
    });
    expect(await readSkill(root, "code-review")).toMatchObject({
      source: "agentkit", sourceId: "agentkit:engineering/references/code-review.md"
    });
    const planned = await loadRequiredSkillSection(root, { id: "work", agent: "author", approval: "none", kind: "agent_turn", skill: "pr-driven-execution" });
    expect(planned?.revision).toMatchObject({ name: "agentkit:engineering/references/verification.md", source: "agentkit" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("uses the AgentKit-backed review practice when an unchanged legacy copy is pending review", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-review-skill-"));
  try {
    await ensureHarnessRepository(root);
    const file = path.join(root, "skills", "code-review", "SKILL.md");
    const content = "# Code review\n\nOld bundled review instructions.";
    vi.spyOn(skillHashHistory, "matchesReleasedSkillHash").mockImplementation(
      (name, hash) => name === "code-review" && hash === hashBody(content)
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    const manifest = emptyRuntimeAssetsManifest();
    manifest.skills["code-review"] = { bundledHash: hashBody(content), bundledBody: content, pendingReview: true, updatedAt: new Date().toISOString() };
    await writeRuntimeAssetsManifest(root, manifest);
    const step = { id: "review", kind: "review", agent: "reviewer", approval: "none", skill: "code-review" } as const;
    expect((await loadRequiredSkillSection(root, step))?.revision)
      .toMatchObject({ source: "agentkit", name: "agentkit:engineering/references/code-review.md" });
    expect(await readFile(file, "utf8")).toBe(content);
    manifest.skills["code-review"].kept = true;
    await writeRuntimeAssetsManifest(root, manifest);
    expect(await readSkill(root, "code-review")).toMatchObject({ source: "harness", content });
    await migrateRuntimeAssets(root);
    expect(await readFile(file, "utf8")).toBe(content);
    delete manifest.skills["code-review"].kept;
    await writeRuntimeAssetsManifest(root, manifest);
    expect((await migrateRuntimeAssets(root)).upgraded.skills).toContain("code-review");
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const backups = path.join(runtimeAssetBackupDir(root), "skill", "code-review");
    expect(await readFile(path.join(backups, (await readdir(backups))[0]!), "utf8")).toBe(content);
    expect((await migrateRuntimeAssets(root)).upgraded.skills).not.toContain("code-review");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("dispatches the default Code Feature planning skill and gives a local override precedence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-default-skill-"));
  try {
    await ensureHarnessRepository(root);
    for (const source of ["agentkit", "harness"]) {
      if (source === "harness")
        await createSkill(root, {
          name: "product-discovery",
          description: "My planning skill",
          body: "My planning contract."
        });
      const skill = await readSkill(root, "product-discovery");
      const runner = new DeterministicAgentRunner("codex");
      runner.setReplies(['{"outcome":"question","text":"Which response should the caller receive?"}']);
      const turn = vi.spyOn(runner, "runTurn");
      const task = await createTask(root, {
        title: "Plan the fixture change",
        description: "Review requirements",
        workflowId: "code-feature",
        source: "manual",
        links: []
      });
      await runTaskTurn(root, task.id, { runner, wait: true });
      expect(turn).toHaveBeenCalledOnce();
      expect(turn.mock.calls[0]?.[0].prompt).toContain(skill.content);
      const run = (await listRuns(root)).find((item) => item.taskId === task.id);
      expect(run).toMatchObject({
        status: "completed",
        preparedSkill: { source, bodySha256: expect.stringMatching(/^[a-f0-9]{64}$/) }
      });
      expect(skill.source).toBe(source);
      if (source === "agentkit") {
        expect(run?.preparedSkill?.version).toBe(skill.source === "agentkit" ? skill.version : undefined);
        await expect(readFile(path.join(root, "skills/product-discovery/SKILL.md"))).rejects.toThrow();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("resolves versioned AgentKit references alongside operator skills without copying the release", async () => {
  const box = await mkdtemp(path.join(tmpdir(), "mc-plugin-"));
  const root = path.join(box, "harness");
  const plugin = path.join(box, "plugin");
  vi.stubEnv("HARNESS_AGENTKIT_ROOT", plugin);
  try {
    await writeAgentKitFixture(plugin);
    await writeFile(
      path.join(plugin, ".codex-plugin/plugin.json"),
      JSON.stringify({
        name: "agentkit",
        version: "0.24.0",
        skills: "./skills/",
        extensions: { "mission-control": { skills: "./host/" } }
      })
    );
    const dir = path.join(plugin, "skills/audit");
    await mkdir(path.join(dir, "references"), { recursive: true });
    await writeFile(
      path.join(dir, "SKILL.md"),
      "---\nname: audit\ndescription: >-\n  Review the repository.\n---\n\nRead references/audit.md."
    );
    const ref = path.join(dir, "references/audit.md");
    await writeFile(ref, "Inspect measured evidence.");
    await symlink("../SKILL.md", path.join(dir, "references/alias.md"));
    await expect(readSkill(root, "agentkit:audit/references/alias.md")).rejects.toThrow();
    await ensureHarnessRepository(root);
    await createSkill(root, { name: "audit", description: "My audit", body: "My own skill." });
    expect(await listSkills(root)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "agentkit:audit",
          description: "Review the repository.",
          source: "agentkit",
          version: "0.24.0"
        }),
        expect.objectContaining({ name: "audit", description: "My audit" })
      ])
    );
    expect(await loadSkillsIndex(root)).toContain("agentkit:audit");
    expect((await readSkill(root, "agentkit:audit/references/audit.md")).content).toBe(
      "Inspect measured evidence."
    );
    await expect(readSkill(root, "agentkit:audit/../../.codex-plugin/plugin.json")).rejects.toThrow();
    await expect(writeSkill(root, "agentkit:audit", "changed")).rejects.toThrow(/read.only/i);
    await expect(readFile(path.join(root, "skills/agentkit:audit/SKILL.md"))).rejects.toThrow();
    const run = await createRun(root, {
      taskId: "fixture",
      taskTitle: "Audit fixture",
      agent: "codex",
      status: "completed",
      startedAt: "2026-01-01",
      artifacts: []
    });
    await expect(readSkillForRun(root, "agentkit:audit/references/audit.md", { runId: run.id }, 5))
      .rejects.toThrow(/too large/i);
    expect((await listRuns(root))[0]?.readSkills ?? []).toHaveLength(0);
    await skillTools.handlers["read_skill"]!(
      { root, runId: run.id },
      { name: "agentkit:audit/references/audit.md" }
    );
    expect((await listRuns(root))[0]?.readSkills).toEqual([
      expect.objectContaining({
        name: "agentkit:audit/references/audit.md",
        version: "0.24.0",
        bodySha256: expect.stringMatching(/^[a-f0-9]{64}$/)
      })
    ]);
    await mkdir(path.join(root, "data/runs", run.id), { recursive: true });
    await writeFile(path.join(root, "data/runs", run.id, "summary.md"), "PRIVATE_SOURCE_MARKER");
    const context = await buildEvolutionReviewContext(root);
    expect(context).not.toContain("PRIVATE_SOURCE_MARKER");
    expect(context).toContain("agentkit:audit/references/audit.md");
    expect(context).not.toContain("Inspect measured evidence.");
    const app = createServer({ root, testMode: true });
    await request(app).put("/api/skills/agentkit%3Aaudit").send({ content: "do not write" }).expect(403);
    const workflow = path.join(root, "workflows/code-feature.yml");
    const original = await readFile(workflow, "utf8");
    const response = await request(app)
      .post("/api/proposals/compare-review-checks")
      .send({ planningSkill: "agentkit:audit" });
    expect(response.status, response.text).toBe(200);
    const proposal = response.body;
    expect(proposal.status).toBe("pending");
    expect(proposal.rationale).toContain("agentkit:audit (agentkit 0.24.0)");
    expect(proposal.rationale).toContain("agentkit:design/references/product-discovery.md (agentkit 0.24.0)");
    expect(proposal.rationale).toContain("Keep the baseline");
    expect(proposal.rationale).not.toContain("Inspect measured evidence.");
    expect(await readFile(workflow, "utf8")).toBe(original);
    await writeFile(ref, "Changed before approval.");
    await request(app).post(`/api/proposals/${proposal.id}/approve`).expect(409);
    await request(app).post(`/api/proposals/${proposal.id}/reject`).expect(200);
    const doc = parseDocument(await readFile(workflow, "utf8"));
    doc.setIn(["steps", "plan", "skill"], "agentkit:audit");
    await writeFile(workflow, doc.toString());
    const snapshot = await readReviewSnapshot(root);
    expect(snapshot.skills.find((s) => s.name === "agentkit:audit")).toMatchObject({
      source: "agentkit",
      version: "0.24.0"
    });
    await writeFile(ref, "Updated reference.");
    await expect(assertReviewSnapshot(root, snapshot.fingerprint)).rejects.toThrow(/changed/);
  } finally {
    vi.unstubAllEnvs();
    await rm(box, { recursive: true, force: true });
  }
}, 90000);

it("invalidates indirect release references and excludes a symlinked reference directory", async () => {
  const box = await mkdtemp(path.join(tmpdir(), "mc-reference-view-"));
  const plugin = path.join(box, "release");
  const root = path.join(box, "harness");
  vi.stubEnv("HARNESS_AGENTKIT_ROOT", plugin);
  try {
    await writeAgentKitFixture(plugin);
    await ensureHarnessRepository(root);
    for (const id of ["extra", "engineering"]) {
      await mkdir(path.join(plugin, "skills", id), { recursive: true });
      await writeFile(
        path.join(plugin, "skills", id, "SKILL.md"),
        id === "extra" ? "[Verification](../engineering/references/check.md)" : "Engineering."
      );
    }
    const reference = path.join(plugin, "skills/engineering/references/check.md");
    await mkdir(path.dirname(reference), { recursive: true });
    await writeFile(reference, "First revision.");
    const hidden = path.join(plugin, "skills/extra/hidden");
    await mkdir(hidden);
    await writeFile(path.join(hidden, "alias.md"), "Unreadable through the live catalog.");
    await symlink("hidden", path.join(plugin, "skills/extra/references"), "dir");
    const snapshot = await readReviewSnapshot(root, "agentkit:extra");
    expect(snapshot.skills.find((skill) => skill.name === "agentkit:extra")?.references).toEqual([]);
    await expect(readSkill(root, "agentkit:extra/references/alias.md")).rejects.toThrow();
    await writeFile(reference, "Second revision.");
    await expect(assertReviewSnapshot(root, snapshot.fingerprint, "agentkit:extra")).rejects.toThrow(/changed/);
  } finally {
    vi.unstubAllEnvs();
    await rm(box, { recursive: true, force: true });
  }
});

describe("release catalog and replay agreement", () => {
  let box: string;
  let plugin: string;
  let root: string;

  beforeEach(async () => {
    box = await mkdtemp(path.join(tmpdir(), "mc-release-view-"));
    root = path.join(box, "harness");
    plugin = path.join(box, "release");
    vi.stubEnv("HARNESS_AGENTKIT_ROOT", plugin);
    await writeAgentKitFixture(plugin);
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(box, { recursive: true, force: true });
  });

  it("freezes a default AgentKit reference and a separately named AgentKit skill", async () => {
    const shared = path.join(plugin, "skills/code-review");
    await mkdir(shared);
    await writeFile(path.join(shared, "SKILL.md"), "Shared review.");
    const snapshot = await readReviewSnapshot(root);
    expect(snapshot.skills.find(skill => skill.name === "code-review")).toMatchObject({ source: "agentkit", sourceId: "agentkit:engineering/references/code-review.md" });
    expect(snapshot.skills.find(skill => skill.name === "agentkit:code-review")?.content).toBe("Shared review.");
    await writeFile(path.join(shared, "SKILL.md"), "Changed shared review.");
    await expect(assertReviewSnapshot(root, snapshot.fingerprint)).rejects.toThrow(/changed/);
  });

  it("skips an unlisted empty release directory when freezing unrelated skills", async () => {
    await mkdir(path.join(plugin, "skills/unfinished"));
    expect((await listSkills(root)).map(skill => skill.name)).not.toContain("agentkit:unfinished");
    const snapshot = await readReviewSnapshot(root);
    expect(snapshot.skills.map(skill => skill.name)).not.toContain("agentkit:unfinished");
    await expect(readReviewSnapshot(root, "agentkit:unfinished")).rejects.toThrow(/unavailable/);
  });

  it("excludes a symlinked manifest skill directory from the catalog and snapshot", async () => {
    const folder = "skills";
    await mkdir(path.join(plugin, "skills/unique"));
    await writeFile(path.join(plugin, "skills/unique/SKILL.md"), "Shared skill.");
    await rename(path.join(plugin, folder), path.join(plugin, "private"));
    await symlink("private", path.join(plugin, folder), "dir");
    const name = "agentkit:unique";
    await expect(readSkill(root, name)).rejects.toThrow();
    await expect(readReviewSnapshot(root, name)).rejects.toThrow(/unavailable/);
  });
});

it("recommends a planning skill only for a verified improvement on matched trials", async () => {
  const { gradePlanningSkillPair } = await import("../src/core/baseline/review-trial.ts");
  const trial = {
    pairId: "pair",
    caseId: "case",
    routing: ["plan/codex/pool/high"],
    terminal: true,
    checksPassed: false,
    reviewEvidence: "accurate" as const,
    attempts: 1,
    elapsedMs: 100
  };
  const skill = {
    name: "agentkit:product-discovery",
    source: "agentkit" as const,
    version: "0.24.0",
    bodySha256: "a".repeat(64)
  };
  const base = {
    planningSkill: skill,
    reviewRetries: 0,
    trial,
    checks: { total: 1, passed: 0, failed: 1, unsupported: 0 }
  };
  const candidate = {
    ...base,
    planningSkill: { ...skill, name: "agentkit:technical-investigation", bodySha256: "b".repeat(64) },
    trial: { ...trial, checksPassed: true, elapsedMs: 1 },
    checks: { total: 1, passed: 1, failed: 0, unsupported: 0 }
  };
  const operation = { name: "planning", source: "mission-control" as const, bodySha256: "c".repeat(64) };
  const using = (leaf: typeof skill) => ({ ...operation, references: [leaf] });
  expect(gradePlanningSkillPair(
    { ...base, planningSkill: using(skill) },
    { ...candidate, planningSkill: using({ ...skill, bodySha256: "d".repeat(64) }) }
  )).toBe("candidate");
  expect(gradePlanningSkillPair(
    { ...base, planningSkill: using(skill) },
    { ...candidate, planningSkill: using({ ...skill, version: "0.25.0" }) }
  )).toBe("baseline");
  expect(gradePlanningSkillPair({ ...base, planningSkill: using({ ...skill, bodySha256: "" }) }, candidate)).toBe("baseline");
  expect(gradePlanningSkillPair(base, candidate)).toBe("candidate");
  expect(gradePlanningSkillPair(base, { ...candidate, trial: { ...candidate.trial, checksPassed: false } })).toBe(
    "baseline"
  );
  expect(gradePlanningSkillPair(base, { ...candidate, planningSkill: null })).toBe("baseline");
  expect(
    gradePlanningSkillPair(base, {
      ...candidate,
      trial: { ...candidate.trial, routing: ["plan/claude/pool/high"] }
    })
  ).toBe("baseline");
  expect(gradePlanningSkillPair({ ...base, checks: candidate.checks, trial: candidate.trial }, candidate)).toBe(
    "baseline"
  );
});

it("reserves branch and artifact mechanics for the Mission Control workflow role", async () => {
  const { stepModifiesRepo, findImplementationStepId } = await import("../src/core/workflows/graph.ts");
  const { findRepoRemediationStepId } = await import("../src/core/workflows/git-pipeline.ts");
  const { shouldAttachWorkspaceArtifacts } = await import("../src/core/workflows/mechanics.ts");
  const step = {
    id: "write",
    kind: "agent_turn" as const,
    agent: "author" as const,
    approval: "none" as const,
    skill: "pr-driven-execution"
  };
  const workflow = { steps: { write: step } };
  expect(findImplementationStepId(workflow)).toBe("write");
  expect(findRepoRemediationStepId(workflow)).toBe("write");
  expect(stepModifiesRepo(step)).toBe(true);
  expect(stepModifiesRepo({ ...step, modifiesRepo: false })).toBe(false);
  expect(shouldAttachWorkspaceArtifacts("frontend-qa")).toBe(true);
  expect(stepModifiesRepo({ ...step, skill: "agentkit:pr-driven-execution" })).toBe(false);
});
