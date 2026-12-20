import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { runtimeAssetBackupDir } from "../bootstrap/runtime-assets/actions.ts";
import { matchesReleasedSkillHash } from "../bootstrap/runtime-assets/hash-history.ts";
import { readRuntimeAssetsManifest, writeRuntimeAssetsManifest } from "../bootstrap/runtime-assets/manifest.ts";
import { withRuntimeAssetMutationLock } from "../bootstrap/runtime-assets/mutation-lock.ts";
import type { RuntimeAssetsManifest } from "../bootstrap/runtime-assets/types.ts";
import { hashBody } from "../inventory/hash.ts";
import { containedPath } from "../paths/contained.ts";
import { agentKitBinding, defaultSkillNames, readDefaultSkill } from "./default-skills.ts";

export function isLegacyDefault(manifest: RuntimeAssetsManifest, name: string, content: string): boolean {
  const entry = Object.hasOwn(manifest.skills, name) ? manifest.skills[name] : undefined;
  const released = matchesReleasedSkillHash(name, createHash("sha256").update(content).digest("hex"));
  if (entry) {
    if (entry.kept || entry.bundledHash !== hashBody(content)) return false;
    if (entry.pendingReview) return Boolean(agentKitBinding(name) && released);
    const body = entry.bundledBody ?? entry.bundledBodyHistory?.[entry.bundledHash];
    if (body !== undefined) return body === content;
  }
  return released;
}

/** Runs under the runtime asset mutation lock. Preserve the exact bytes for recovery. */
export async function archiveSupersededSkill(root: string, name: string, manifest: RuntimeAssetsManifest): Promise<boolean> {
  if (!agentKitBinding(name) && !["harness-memory", "harness-turn-loop", "proposal-first"].includes(name)) return false;
  const file = containedPath(root, path.join("skills", name, "SKILL.md"));
  if (!file || !(await lstat(file)).isFile() || !containedPath(await realpath(root), await realpath(file))) return false;
  const content = await readFile(file, "utf8");
  if (!isLegacyDefault(manifest, name, content)) return false;
  if (!agentKitBinding(name) && !matchesReleasedSkillHash(name, createHash("sha256").update(content).digest("hex"))) return false;
  await readDefaultSkill(root, name);
  const dir = containedPath(runtimeAssetBackupDir(root), path.join("skill", name));
  if (!dir) throw new Error("Invalid skill backup path.");
  await mkdir(dir, { recursive: true });
  await rename(file, path.join(dir, `${Date.now()}-${randomUUID()}.bak`));
  return true;
}

async function replaceLocalFile(file: string, content: string, existing: boolean) {
  await mkdir(path.dirname(file), { recursive: true });
  if (!existing) return writeFile(file, content, { encoding: "utf8", flag: "wx" });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", flag: "wx", mode: (await stat(file)).mode });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

/** Explicit edits share the asset reset lock. Merely resolving a released default never edits state. */
export function saveLocalSkill(
  root: string, name: string, file: string, create: boolean, render: (existing: string) => string
) {
  return withRuntimeAssetMutationLock(root, async () => {
    const before = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const manifest = await readRuntimeAssetsManifest(root);
    const legacy = before !== null && isLegacyDefault(manifest, name, before);
    if (create && before !== null) {
      if (!legacy || !defaultSkillNames.includes(name)) throw new Error("Skill exists.");
    } else if (!create && before === null) {
      if (defaultSkillNames.includes(name)) {
        throw new Error("Packaged skills are read-only. Add a local skill to customize one.");
      }
      throw new Error("Skill not found.");
    }
    const content = render(before ?? "");
    if (legacy && before !== null) {
      const dir = containedPath(runtimeAssetBackupDir(root), path.join("skill", name));
      if (!dir) throw new Error("Invalid skill backup path.");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${Date.now()}-${randomUUID()}.bak`), before, { mode: 0o600, flag: "wx" });
    }
    // A user may deliberately save the same bytes as a shipped version.
    const pin = legacy || isLegacyDefault(manifest, name, content);
    if (pin) {
      const entry = { ...manifest.skills[name], bundledHash: manifest.skills[name]?.bundledHash ?? hashBody(before ?? content),
        updatedAt: new Date().toISOString(), kept: true };
      await writeRuntimeAssetsManifest(root, { ...manifest, skills: { ...manifest.skills, [name]: entry } });
    }
    try {
      await replaceLocalFile(file, content, before !== null);
    } catch (error) {
      if (pin) await writeRuntimeAssetsManifest(root, manifest);
      if (create && (error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Skill exists.");
      throw error;
    }
    return { name, content };
  });
}
