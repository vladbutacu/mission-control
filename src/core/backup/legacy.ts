import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { generationPath } from "../bootstrap/project-generation.ts";
import { inspectFile } from "../../memory/project-identity.ts";
import type { StateBackupManifest } from "./archive.ts";

// 0.23 stored no generation entry or layout field. Its manifest has this exact exclusion list.
const previousExclusions = [
  "Connector credentials: data/state/connector-tokens.json",
  "Live server identity and transient locks",
  "MCP audit arguments and results",
  "Rebuildable operational history search index",
  "Referenced worktrees and temporary workspaces",
  "External repositories, provider credentials, and machine keychains",
  "Credential-bearing agent settings are redacted; reconfigure custom provider environment values"
];

export function legacyArchive(manifest: StateBackupManifest) {
  return manifest.projectMemory === "legacy" ||
    (manifest.projectMemory === undefined && JSON.stringify(manifest.exclusions) === JSON.stringify(previousExclusions));
}

export function derivedFile(path: string) {
  return /^data\/state\/(?:projects\/[^/]+\/)?memory-index(?:\/|$)/.test(path) ||
    /^data\/runs\/[^/]+\/prompt\.md$/.test(path);
}

export async function verifyLegacyLayout(root: string, paths: readonly string[]) {
  if (!paths.includes("data/state/tasks.json") || !paths.includes("data/state/runs.json") ||
      paths.some(path => path === "data/project-generation.json" || /^data\/state\/projects\/[^/]+\/notes\.db/.test(path)) ||
      await inspectFile(join(root, "data/project-switch.json"))) throw Error("Invalid legacy project generation.");
  for (const name of ["project-access", "project-history"]) {
    const folder = join(root, "data", name);
    const info = await inspectFile(folder);
    if (info && (!info.isDirectory() || (await readdir(folder)).length)) throw Error("Existing project enrollment requires recovery.");
  }
  const projects = paths.includes("data/state/projects.json")
    ? JSON.parse(await readFile(join(root, "data/state/projects.json"), "utf8")) : [];
  if (!Array.isArray(projects)) throw Error("Invalid project registry.");
  const owners = new Set<string>();
  for (const project of projects) {
    if (typeof project?.id !== "string" || !/^[\w-]+$/.test(project.id) || owners.has(project.id)) {
      throw Error("Invalid legacy project enrollment.");
    }
    owners.add(project.id);
  }
  const pages: string[] = [];
  for (const path of paths) {
    if (!/^data\/(?:memory|state\/projects\/[^/]+\/memory)(?:\/|$)/.test(path)) continue;
    const match = /^data\/state\/projects\/([^/]+)\/memory\/pages\/.+\.md$/.exec(path);
    if (!match || !owners.has(match[1]!)) throw Error("Resolve unowned legacy notes before recovery: " + path);
    pages.push(path);
  }
  return pages;
}

export async function restoreLegacyLayout(stage: string, paths: readonly string[], omit: boolean) {
  const pages = await verifyLegacyLayout(stage, paths);
  if (omit) {
    for (const path of pages) await unlink(join(stage, path));
  } else {
    // Empty directories are absent from archives. The upgrade requires this writer fence.
    await mkdir(join(stage, generationPath), { recursive: true });
  }
}
