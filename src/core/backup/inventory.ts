import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { redactValue } from "../inventory/redact.ts";
import type { StateBackupFile } from "./archive.ts";
import { derivedFile, verifyLegacyLayout } from "./legacy.ts";
import { generationPath } from "../bootstrap/project-generation.ts";
import { archivedGeneration, verifyProjectInventory } from "./project-memory.ts";

export const MAX_MANIFEST_ENTRIES = 200_000;
const INCLUDED_ROOTS = ["data/state", "data/runs", "data/memory", "kernel", "skills", "workflows"] as const;
export const EXCLUSIONS = [
  "Connector credentials: data/state/connector-tokens.json",
  "Live server identity and transient locks",
  "MCP audit arguments and results",
  "Sam private state and temporary project sessions",
  "Rebuildable project indexes and generated run prompts",
  "Project note keys. Keep the original enrollment available for recovery.",
  "Rebuildable operational history search index",
  "Referenced worktrees and temporary workspaces",
  "External repositories, provider credentials, and machine keychains",
  "Credential-bearing agent settings are redacted; reconfigure custom provider environment values"
] as const;
const EXCLUDED_PATHS = new Set([
  "data/state/connector-tokens.json",
  "data/state/server.json",
  "data/state/history-index.json"
]);
const EXCLUDED_TREES = [
  "data/state/mcp-audit",
  "data/state/worktrees",
  "data/state/scratch",
  "data/state/history-index",
  "data/state/.backup-writers",
  "data/state/.backup-exclusive.lock"
];

function isExcluded(relativePath: string, legacy = false): boolean {
  if (/^data\/state\/sam(?:-|\/|$)/.test(relativePath) ||
      (!legacy && derivedFile(relativePath)) ||
      /^data\/state\/projects\/[^/]+\/notes\.db[.-]/.test(relativePath)) return true;
  if (EXCLUDED_PATHS.has(relativePath)) return true;
  if (EXCLUDED_TREES.some((tree) => relativePath === tree || relativePath.startsWith(`${tree}/`))) return true;
  const basename = path.posix.basename(relativePath);
  return basename.endsWith(".lock") || basename.endsWith(".tmp");
}

function isIncluded(relativePath: string): boolean {
  return INCLUDED_ROOTS.some((root) => relativePath === root || relativePath.startsWith(`${root}/`));
}

export function assertArchivePath(value: unknown, legacy = false): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\") || value.includes("\0")) {
    throw new Error("Backup contains an unsafe path.");
  }
  const segments = value.split("/");
  if (value.startsWith("/") || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Backup contains a path that escapes its state root.");
  }
  if (value === archivedGeneration) return;
  if (!isIncluded(value) || isExcluded(value, legacy) || value === generationPath) {
    throw new Error(`Backup contains a path outside the supported restore scope: ${value}`);
  }
}

async function walkFiles(root: string, dir: string, files: string[]): Promise<void> {
  const entries = await readdir(path.join(root, dir), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const relative = `${dir}/${entry.name}`;
    if (isExcluded(relative)) continue;
    if (entry.isSymbolicLink()) throw new Error(`Cannot back up symbolic link: ${relative}`);
    if (entry.isDirectory()) {
      await walkFiles(root, relative, files);
      continue;
    }
    if (!entry.isFile()) throw new Error(`Cannot back up non-regular file: ${relative}`);
    files.push(relative);
  }
}

export async function inventory(root: string): Promise<{ files: StateBackupFile[]; overrides: Map<string, Buffer>; legacy: boolean }> {
  const paths: string[] = [];
  for (const includedRoot of INCLUDED_ROOTS) {
    try {
      const info = await lstat(path.join(root, includedRoot));
      if (info.isSymbolicLink()) throw new Error(`Cannot back up symbolic link: ${includedRoot}`);
      if (info.isDirectory()) await walkFiles(root, includedRoot, paths);
      else if (info.isFile() && !isExcluded(includedRoot)) paths.push(includedRoot);
      else throw new Error(`Cannot back up non-regular path: ${includedRoot}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const legacy = !paths.includes(generationPath) &&
    await lstat(path.join(root, generationPath)).then(info => info.isDirectory(), (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
  if (legacy) await verifyLegacyLayout(root, paths);
  else await verifyProjectInventory(root, paths);
  paths.sort((a, b) => a.localeCompare(b));
  const files: StateBackupFile[] = [];
  const overrides = new Map<string, Buffer>();
  for (const relativePath of paths) {
    const filePath = path.join(root, ...relativePath.split("/"));
    const info = await stat(filePath);
    const hash = createHash("sha256");
    let size = 0;
    if (relativePath === "data/state/agent-config.json" || relativePath === "data/state/stage-model-pools.json") {
      const source = await readFile(filePath, "utf8");
      let sanitized: string;
      try {
        sanitized = `${JSON.stringify(redactValue(JSON.parse(source) as unknown), null, 2)}\n`;
      } catch {
        throw new Error(`Cannot safely back up credential-bearing settings: ${relativePath}`);
      }
      if (Buffer.byteLength(source) !== info.size) throw new Error(`File changed while it was inventoried: ${relativePath}`);
      const bytes = Buffer.from(sanitized);
      overrides.set(relativePath, bytes);
      size = bytes.length;
      hash.update(bytes);
    } else {
      for await (const chunk of createReadStream(filePath)) {
        size += chunk.length;
        hash.update(chunk);
      }
    }
    if (!overrides.has(relativePath) && info.size !== size) throw new Error(`File changed while it was inventoried: ${relativePath}`);
    files.push({ path: relativePath === generationPath ? archivedGeneration : relativePath, size, sha256: hash.digest("hex") });
  }
  if (files.length > MAX_MANIFEST_ENTRIES) throw new Error("State contains too many files to back up safely.");
  return { files, overrides, legacy };
}
