import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { readRuntimeAssetsManifest, writeRuntimeAssetsManifest } from "../src/core/bootstrap/runtime-assets/manifest.ts";
import { runtimeAssetBackupDir } from "../src/core/bootstrap/runtime-assets/actions.ts";
import { createSkill, listSkills, readSkill, searchSkillText, writeSkill } from "../src/core/catalog/skills-catalog.ts";
import { hashBody } from "../src/core/inventory/hash.ts";

const id = "content-production";
const canonical = "agentkit:writing/references/prose.md";
const legacy = "---\nname: code-review\ndescription: Older shipped review\n---\n\nHistorical fixture.";
const input = { name: id, description: "My criteria", body: "Operator-only review criteria." };
let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mc-skill-upgrade-"));
  await ensureHarnessRepository(root);
  file = path.join(root, "skills", id, "SKILL.md");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, legacy);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function owned(flags: { kept?: boolean; pendingReview?: boolean } = {}) {
  const manifest = await readRuntimeAssetsManifest(root);
  manifest.skills[id] = { bundledHash: hashBody(legacy), bundledBody: legacy, updatedAt: "2025-01-01", ...flags };
  await writeRuntimeAssetsManifest(root, manifest);
}

it("resolves a proven old default through AgentKit without rewriting the runtime file", async () => {
  await owned();
  const external = await readSkill(root, canonical);
  expect(await readSkill(root, id)).toMatchObject({ name: id, source: "agentkit", content: external.content });
  const catalog = await listSkills(root);
  expect(catalog.some(skill => skill.name === id)).toBe(true);
  expect(catalog.find(skill => skill.name === id)?.sourceId).toBe(canonical);
  expect(await searchSkillText(root, "Historical fixture")).not.toContain(id);
  expect(await readFile(file, "utf8")).toBe(legacy);
  vi.stubEnv("HARNESS_AGENTKIT_ROOT", path.join(root, "missing-release"));
  await expect(readSkill(root, id)).rejects.toThrow(/AgentKit/);
  expect(await readFile(file, "utf8")).toBe(legacy);
  expect((await readSkill(root, "add-agent-cli")).source).toBe("mission-control");
});

it.each(["customized", "kept", "pendingReview", "unproved"])("preserves %s files with the same workflow ID", async state => {
  if (state !== "unproved") await owned({ ...(state === "kept" ? { kept: true } : {}), ...(state === "pendingReview" ? { pendingReview: true } : {}) });
  const content = state === "customized" ? legacy + "\nOperator amendment." : legacy;
  await writeFile(file, content);
  expect(await readSkill(root, id)).toMatchObject({ source: "harness", content });
  expect((await listSkills(root)).some(skill => skill.name === id)).toBe(true);
  await expect(createSkill(root, input)).rejects.toThrow("Skill exists");
  expect(await readFile(file, "utf8")).toBe(content);
});

it.each(["hash-only", "history-only"])("keeps a whitespace edit local with %s evidence", async evidence => {
  const manifest = await readRuntimeAssetsManifest(root);
  if (evidence === "hash-only") {
    manifest.skills[id] = { bundledHash: hashBody(legacy), updatedAt: "2025-01-01" };
  } else {
    manifest.hashHistory!.skills[id] = [hashBody(legacy)];
  }
  await writeRuntimeAssetsManifest(root, manifest);
  const edit = legacy + "\n ";
  await writeFile(file, edit);
  expect(await readSkill(root, id)).toMatchObject({ source: "harness", content: edit });
});

it("creates one explicit local override of a dormant default and backs up the old bytes", async () => {
  await owned();
  const results = await Promise.allSettled([createSkill(root, input), createSkill(root, input)]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect((await readSkill(root, id)).content).toContain(input.body);
  expect((await readSkill(root, canonical)).content).not.toContain(input.body);
  const dir = path.join(runtimeAssetBackupDir(root), "skill", id);
  const backups = await readdir(dir);
  expect(backups).toHaveLength(1);
  expect(await readFile(path.join(dir, backups[0]!), "utf8")).toBe(legacy);
  await writeSkill(root, id, legacy);
  expect(await readSkill(root, id)).toMatchObject({ source: "harness", content: legacy });
});
