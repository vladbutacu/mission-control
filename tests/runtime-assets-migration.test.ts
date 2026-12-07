import { chmod, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { readDefaultSkill } from "../src/core/catalog/default-skills.ts";
import { readSkill } from "../src/core/catalog/skills-catalog.ts";
import { workflowSkillIds } from "./helpers/agentkit-release.ts";
import {
  diffRuntimeAsset,
  inspectRuntimeAssets,
  keepRuntimeAsset,
  migrateRuntimeAssets,
  readRuntimeAssetsManifest,
  resetRuntimeAsset,
  runtimeAssetBackupDir,
  workflowBundledHash
} from "../src/core/bootstrap/runtime-assets/index.ts";
import { hashBody } from "../src/core/inventory/hash.ts";
import {
  assertWorkflowSkillReferences,
  findMissingWorkflowSkillReferences
} from "../src/core/workflows/skill-validation.ts";
import {
  ensureWorkflowFiles,
  loadWorkflow,
  resetWorkflowCache,
  workflowFilePath
} from "../src/core/workflows/cache.ts";
import { bundledWorkflowsDir } from "../src/core/workflows/paths.ts";
import { validateWorkflow } from "../src/core/workflows/validate.ts";
import { parse as parseYaml } from "yaml";

describe("runtime assets migration", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-runtime-assets-"));
    resetWorkflowCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetWorkflowCache();
    await rm(root, { recursive: true, force: true });
  });

  async function writeLocalChecks(body: string) {
    const dir = path.join(root, "skills", "harness-checks");
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, "SKILL.md");
    await writeFile(target, body, "utf8");
    return target;
  }

  it("fresh install seeds workflow hashes and keeps the release external", async () => {
    await ensureHarnessRepository(root);

    const manifest = await readRuntimeAssetsManifest(root);
    expect(Object.keys(manifest.workflows).length).toBeGreaterThan(0);
    expect(manifest.skills).toEqual({});
    const skillEntries = await readdir(path.join(root, "skills"), { withFileTypes: true });
    expect(skillEntries.filter(entry => entry.isDirectory())).toEqual([]);

    const codeFeature = await readFile(workflowFilePath(root, "code-feature"), "utf8");
    const bundled = await readFile(path.join(bundledWorkflowsDir(), "code-feature.yml"), "utf8");
    expect(await workflowBundledHash(codeFeature)).toBe(await workflowBundledHash(bundled));

    for (const id of workflowSkillIds) {
      const skill = await readSkill(root, id);
      expect(["agentkit", "mission-control"]).toContain(skill.source);
      if (skill.source === "agentkit") expect((await readSkill(root, skill.sourceId)).content).toBe(skill.content);
    }
  });

  it("auto-upgrades an unchanged old install when bundled content changes", async () => {
    await ensureHarnessRepository(root);
    const bundledPath = path.join(bundledWorkflowsDir(), "code-feature.yml");
    const bundled = await readFile(bundledPath, "utf8");
    const oldText = bundled.replace("name: Code Feature", "name: Code Feature Legacy");
    const oldHash = await workflowBundledHash(oldText);

    await writeFile(workflowFilePath(root, "code-feature"), oldText, "utf8");
    const manifest = await readRuntimeAssetsManifest(root);
    manifest.workflows["code-feature"] = { bundledHash: oldHash, updatedAt: "2020-01-01T00:00:00.000Z" };
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );
    resetWorkflowCache();

    const result = await migrateRuntimeAssets(root);
    expect(result.upgraded.workflows).toContain("code-feature");

    const runtime = await readFile(workflowFilePath(root, "code-feature"), "utf8");
    expect(runtime).toContain("name: Code Feature");
    expect(runtime).not.toContain("Code Feature Legacy");

    const updated = await readRuntimeAssetsManifest(root);
    expect(updated.workflows["code-feature"]?.bundledHash).toBe(await workflowBundledHash(bundled));
  });

  it("never overwrites a customized workflow without explicit reset", async () => {
    await ensureHarnessRepository(root);
    const bundled = await readFile(path.join(bundledWorkflowsDir(), "bugfix.yml"), "utf8");
    const customized = bundled.replace("name: Bugfix", "name: Operator Bugfix");
    await writeFile(workflowFilePath(root, "bugfix"), customized, "utf8");
    const manifest = await readRuntimeAssetsManifest(root);
    manifest.workflows["bugfix"] = {
      bundledHash: await workflowBundledHash(bundled),
      updatedAt: "2020-01-01T00:00:00.000Z"
    };
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );
    resetWorkflowCache();

    const result = await migrateRuntimeAssets(root);
    expect(result.pendingReview.workflows).toContain("bugfix");
    expect(result.upgraded.workflows).not.toContain("bugfix");

    const runtime = await readFile(workflowFilePath(root, "bugfix"), "utf8");
    expect(runtime).toContain("Operator Bugfix");
  });

  it("never overwrites a customized workflow when manifest entry is missing", async () => {
    await ensureHarnessRepository(root);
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

    const result = await migrateRuntimeAssets(root);
    expect(result.pendingReview.workflows).toContain("bugfix");
    expect(result.upgraded.workflows).not.toContain("bugfix");

    const runtime = await readFile(workflowFilePath(root, "bugfix"), "utf8");
    expect(runtime).toContain("Operator Bugfix");

    const updated = await readRuntimeAssetsManifest(root);
    expect(updated.workflows["bugfix"]?.bundledHash).toBe(await workflowBundledHash(customized));
  });

  it("never overwrites a customized skill when manifest entry is missing", async () => {
    await ensureHarnessRepository(root);
    const release = (await readDefaultSkill(root, "harness-checks")).content;
    const customized = release + "\n\n## Operator note\n";
    const skillPath = await writeLocalChecks(customized);
    const manifest = await readRuntimeAssetsManifest(root);
    delete manifest.skills["harness-checks"];
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );

    const result = await migrateRuntimeAssets(root);
    expect(result.untouched.skills).toContain("harness-checks");
    expect(result.upgraded.skills).not.toContain("harness-checks");
    expect(await readFile(skillPath, "utf8")).toContain("Operator note");

    const updated = await readRuntimeAssetsManifest(root);
    expect(updated.skills["harness-checks"]).toBeUndefined();
    expect((await readSkill(root, "harness-checks")).content).toBe(customized);
  });

  it("reviews unchanged-old workflow without manifest until reset", async () => {
    await ensureHarnessRepository(root);
    const bundledPath = path.join(bundledWorkflowsDir(), "code-feature.yml");
    const bundled = await readFile(bundledPath, "utf8");
    const oldText = bundled.replace("name: Code Feature", "name: Code Feature Legacy");
    const oldHash = await workflowBundledHash(oldText);
    await writeFile(workflowFilePath(root, "code-feature"), oldText, "utf8");
    const manifest = await readRuntimeAssetsManifest(root);
    delete manifest.workflows["code-feature"];
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );
    resetWorkflowCache();

    const first = await migrateRuntimeAssets(root);
    expect(first.pendingReview.workflows).toContain("code-feature");
    expect(first.upgraded.workflows).not.toContain("code-feature");
    expect(await readFile(workflowFilePath(root, "code-feature"), "utf8")).toBe(oldText);

    const mid = await readRuntimeAssetsManifest(root);
    expect(mid.workflows["code-feature"]?.bundledHash).toBe(oldHash);
    expect(mid.workflows["code-feature"]?.pendingReview).toBe(true);

    const second = await migrateRuntimeAssets(root);
    expect(second.pendingReview.workflows).toContain("code-feature");
    expect(second.upgraded.workflows).not.toContain("code-feature");
    expect(await readFile(workflowFilePath(root, "code-feature"), "utf8")).toBe(oldText);

    await resetRuntimeAsset(root, "workflow", "code-feature");
    expect(await readFile(workflowFilePath(root, "code-feature"), "utf8")).toContain("name: Code Feature");
  });

  it("preserves review-baselined customizations across boot migrate passes", async () => {
    await ensureHarnessRepository(root);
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

    await ensureHarnessRepository(root);
    await ensureWorkflowFiles(root);

    const runtime = await readFile(workflowFilePath(root, "bugfix"), "utf8");
    expect(runtime).toContain("Operator Bugfix");

    const updated = await readRuntimeAssetsManifest(root);
    expect(updated.workflows["bugfix"]?.pendingReview).toBe(true);

    const inspected = await inspectRuntimeAssets(root);
    expect(inspected.pendingReview.workflows).toContain("bugfix");
    expect(inspected.upgraded.workflows).not.toContain("bugfix");
  });

  it("keepRuntimeAsset pins customized workflow against later migrate", async () => {
    await ensureHarnessRepository(root);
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

    const before = await migrateRuntimeAssets(root);
    expect(before.pendingReview.workflows).toContain("bugfix");

    const kept = await keepRuntimeAsset(root, "workflow", "bugfix");
    expect(kept.bundledHash).toBe(await workflowBundledHash(customized));

    const afterKeep = await readRuntimeAssetsManifest(root);
    expect(afterKeep.workflows["bugfix"]?.kept).toBe(true);
    expect(afterKeep.workflows["bugfix"]?.pendingReview).toBeUndefined();

    const afterMigrate = await migrateRuntimeAssets(root);
    expect(afterMigrate.pendingReview.workflows).not.toContain("bugfix");
    expect(afterMigrate.upgraded.workflows).not.toContain("bugfix");
    expect(await readFile(workflowFilePath(root, "bugfix"), "utf8")).toContain("Operator Bugfix");

    const finalManifest = await readRuntimeAssetsManifest(root);
    expect(finalManifest.workflows["bugfix"]?.kept).toBe(true);
    expect(finalManifest.workflows["bugfix"]?.bundledHash).toBe(await workflowBundledHash(customized));
  });

  it("keepRuntimeAsset clears pending review for a customized workflow", async () => {
    await ensureHarnessRepository(root);
    const bundled = await readFile(path.join(bundledWorkflowsDir(), "bugfix.yml"), "utf8");
    const customized = bundled.replace("name: Bugfix", "name: Operator Bugfix");
    await writeFile(workflowFilePath(root, "bugfix"), customized, "utf8");
    const manifest = await readRuntimeAssetsManifest(root);
    manifest.workflows["bugfix"] = {
      bundledHash: await workflowBundledHash(bundled),
      updatedAt: "2020-01-01T00:00:00.000Z"
    };
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );
    resetWorkflowCache();

    const before = await migrateRuntimeAssets(root);
    expect(before.pendingReview.workflows).toContain("bugfix");

    const kept = await keepRuntimeAsset(root, "workflow", "bugfix");
    expect(kept.bundledHash).toBe(await workflowBundledHash(customized));

    const after = await inspectRuntimeAssets(root);
    expect(after.pendingReview.workflows).not.toContain("bugfix");
    expect(await readFile(workflowFilePath(root, "bugfix"), "utf8")).toContain("Operator Bugfix");

    const pinned = await readRuntimeAssetsManifest(root);
    expect(pinned.workflows["bugfix"]?.kept).toBe(true);
  });

  it("leaves runtime-only workflows and skills untouched", async () => {
    await ensureHarnessRepository(root);
    await writeFile(
      path.join(root, "workflows", "operator-only.yml"),
      `id: operator-only
name: Operator Only
initial: done
defaults:
  agents:
    author: claude
    reviewer: codex
steps:
  done:
    kind: terminal
    agent: none
    approval: none
`,
      "utf8"
    );
    await mkdir(path.join(root, "skills", "operator-skill"), { recursive: true });
    await writeFile(
      path.join(root, "skills", "operator-skill", "SKILL.md"),
      `---
name: operator-skill
description: Operator-authored skill.
---

# Operator Skill
`,
      "utf8"
    );

    const result = await migrateRuntimeAssets(root);
    expect(result.untouched.workflows).toContain("operator-only");
    expect(result.untouched.skills).toContain("operator-skill");
    expect(await readFile(path.join(root, "skills", "operator-skill", "SKILL.md"), "utf8")).toContain(
      "Operator Skill"
    );
  });

  it("preserves runtime copies of removed bundled workflows", async () => {
    await ensureHarnessRepository(root);
    const legacyPath = path.join(root, "workflows", "retired-flow.yml");
    const legacyBody = `id: retired-flow
name: Retired Flow
initial: done
defaults:
  agents:
    author: claude
    reviewer: codex
steps:
  done:
    kind: terminal
    agent: none
    approval: none
`;
    await writeFile(legacyPath, legacyBody, "utf8");

    const result = await migrateRuntimeAssets(root);
    expect(result.untouched.workflows).toContain("retired-flow");
    expect(await readFile(legacyPath, "utf8")).toBe(legacyBody);
  });

  it("backs up the customized skill before an explicit reset to the packaged operation", async () => {
    await ensureHarnessRepository(root);
    const release = (await readDefaultSkill(root, "harness-checks")).content;
    const customized = release + "\n\n## Operator note\n";
    const skillPath = await writeLocalChecks(customized);

    const diff = await diffRuntimeAsset(root, "skill", "harness-checks");
    expect(diff.status).toBe("runtime-customized");
    expect(diff.runtimeBody).toContain("Operator note");
    expect(diff.bundledBody).toBe(release);

    const reset = await resetRuntimeAsset(root, "skill", "harness-checks");
    expect(reset.backupPath).toContain(runtimeAssetBackupDir(root));
    expect(await readFile(skillPath, "utf8")).toBe(diff.bundledBody);
    expect(await readFile(reset.backupPath, "utf8")).toBe(customized);
  });

  it("fresh workflow validation resolves the AgentKit skill contract", async () => {
    await ensureHarnessRepository(root);

    const bugfix = await loadWorkflow(root, "bugfix");
    await expect(assertWorkflowSkillReferences(root, bugfix)).resolves.toBeUndefined();
    const skill = await readSkill(root, "technical-investigation");
    expect(skill.name).toBe("technical-investigation");
    expect(skill).toMatchObject({ source: "agentkit", sourceId: "agentkit:design/references/codebase-design.md" });
  });

  it("auto-upgrades a real v0.8 install without a manifest", async () => {
    await ensureHarnessRepository(root);
    const workflowPath = workflowFilePath(root, "bugfix");
    const oldBody = await readFile(path.join(process.cwd(), "tests", "fixtures", "bugfix-v0.8.yml"), "utf8");
    const oldHash = await workflowBundledHash(oldBody);
    await writeFile(workflowPath, oldBody, "utf8");
    await rm(path.join(root, "data", "state", "runtime-assets-manifest.json"));

    const result = await migrateRuntimeAssets(root);
    expect(result.upgraded.workflows).toContain("bugfix");
    expect(await workflowBundledHash(await readFile(workflowPath, "utf8"))).not.toBe(oldHash);

    const updated = await readRuntimeAssetsManifest(root);
    expect(updated.workflows["bugfix"]?.priorBundledHash).toBe(oldHash);
    expect(updated.workflows["bugfix"]?.bundledBodyHistory?.[oldHash]).toBe(oldBody);
  });

  it("upgrades the latest released workflow without a manifest", async () => {
    await ensureHarnessRepository(root);
    const workflowPath = workflowFilePath(root, "code-feature");
    const releasedBody = await readFile(
      path.join(process.cwd(), "tests", "fixtures", "code-feature-v0.12.1.yml"),
      "utf8"
    );
    expect(await workflowBundledHash(releasedBody)).toBe(
      "2089f6cf2e41e609899632338965df396e855be8552d26e43434e03c607d24d7"
    );
    await writeFile(workflowPath, releasedBody, "utf8");
    await rm(path.join(root, "data", "state", "runtime-assets-manifest.json"));

    const result = await migrateRuntimeAssets(root);
    expect(result.upgraded.workflows).toContain("code-feature");

    const upgraded = await readFile(workflowPath, "utf8");
    expect(upgraded).toContain("author: auto");
    expect(upgraded).toContain("reviewer: auto");
    expect(upgraded).not.toContain("agent: claude");
    expect(upgraded).not.toContain("agent: codex");
  });

  it("recovers an installed skill ancestor when its recorded hash matches the runtime file", async () => {
    await ensureHarnessRepository(root);
    const release = (await readDefaultSkill(root, "harness-checks")).content;
    const customized = release + "\n\n## Operator note\n";
    await writeLocalChecks(customized);
    const manifest = await readRuntimeAssetsManifest(root);
    manifest.skills["harness-checks"] = {
      bundledHash: hashBody(customized),
      priorBundledHash: hashBody(release),
      updatedAt: "2020-01-01T00:00:00.000Z",
      pendingReview: true
    };
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );

    const diff = await diffRuntimeAsset(root, "skill", "harness-checks");
    expect(diff.runtimeBody).toContain("Operator note");
    expect(diff.bundledBody).toBe(release);
    expect(diff.priorBundledHash).toBe(hashBody(customized));
    expect(diff.priorBundledBody).toBe(customized);
  });

  it("uses the installed v2 body as the common ancestor for a v3 comparison", async () => {
    await ensureHarnessRepository(root);
    const currentV3 = (await readDefaultSkill(root, "harness-checks")).content;
    const installedV2 = "Previous released version of the checks contract.";
    const customizedV2 = `${installedV2}\n\n## Local v2 note\n`;
    await writeLocalChecks(customizedV2);
    const manifest = await readRuntimeAssetsManifest(root);
    manifest.skills["harness-checks"] = {
      bundledHash: hashBody(installedV2),
      bundledBody: installedV2,
      updatedAt: "2020-01-01T00:00:00.000Z"
    };
    await writeFile(
      path.join(root, "data", "state", "runtime-assets-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );

    const diff = await diffRuntimeAsset(root, "skill", "harness-checks");
    expect(diff.bundledBody).toBe(currentV3);
    expect(diff.runtimeBody).toBe(customizedV2);
    expect(diff.priorBundledHash).toBe(hashBody(installedV2));
    expect(diff.priorBundledBody).toBe(installedV2);
  });

  it.each(["missing", "incompatible"])("validation identifies the blocked skill with a %s release", async (state) => {
    await ensureHarnessRepository(root);
    const plugin = path.join(root, "test-release");
    if (state === "incompatible") {
      // An older AgentKit release can expose ordinary routers without the referenced portable leaves.
      await mkdir(path.join(plugin, ".codex-plugin"), { recursive: true });
      await mkdir(path.join(plugin, "skills"), { recursive: true });
      await writeFile(path.join(plugin, ".codex-plugin/plugin.json"), JSON.stringify({ name: "agentkit", version: "0.1.0", skills: "./skills/" }));
    }
    vi.stubEnv("HARNESS_AGENTKIT_ROOT", plugin);
    resetWorkflowCache();
    const bugfix = validateWorkflow(
      parseYaml(await readFile(path.join(bundledWorkflowsDir(), "bugfix.yml"), "utf8"))
    );
    const missing = await findMissingWorkflowSkillReferences(root, bugfix);
    expect(missing).toContain("technical-investigation");
    await expect(assertWorkflowSkillReferences(root, bugfix)).rejects.toThrow("technical-investigation");
  });

  it("leaves manifest and runtime unchanged when a bundled write fails", async () => {
    await ensureHarnessRepository(root);
    const bundled = await readFile(path.join(bundledWorkflowsDir(), "technical-debt.yml"), "utf8");
    const oldText = bundled.replace("name: Technical Debt", "name: Technical Debt Legacy");
    const oldHash = await workflowBundledHash(oldText);
    const target = workflowFilePath(root, "technical-debt");
    await writeFile(target, oldText, "utf8");
    const manifest = await readRuntimeAssetsManifest(root);
    manifest.workflows["technical-debt"] = { bundledHash: oldHash, updatedAt: "2020-01-01T00:00:00.000Z" };
    const manifestPath = path.join(root, "data", "state", "runtime-assets-manifest.json");
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await chmod(target, 0o444);

    try {
      const result = await migrateRuntimeAssets(root);
      expect(result.errors.some((entry) => entry.id === "technical-debt")).toBe(true);
      expect(await readFile(target, "utf8")).toBe(oldText);
      const reloaded = await readRuntimeAssetsManifest(root);
      expect(reloaded.workflows["technical-debt"]?.bundledHash).toBe(oldHash);
    } finally {
      await chmod(target, 0o644);
    }
  });
});
