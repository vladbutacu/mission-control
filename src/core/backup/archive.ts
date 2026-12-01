import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, link, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { acquireStateBackupLock } from "./coordination.ts";
import { withBackupLockReclaim } from "./lock-reclaim.ts";
import { normalizeRestoredWork, validateRestoredJson } from "./restore-safety.ts";
import { redactValue } from "../inventory/redact.ts";

const MAGIC = Buffer.from("MCBK0001");
const MAX_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_ENTRIES = 200_000;
const READ_CHUNK_BYTES = 64 * 1024;
const INCLUDED_ROOTS = ["data/state", "data/runs", "data/memory", "kernel", "skills", "workflows"] as const;
const EXCLUSIONS = [
  "Connector credentials: data/state/connector-tokens.json",
  "Live server identity and transient locks",
  "MCP audit arguments and results",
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

export interface StateBackupFile {
  path: string;
  size: number;
  sha256: string;
}

export interface StateBackupManifest {
  format: "mission-control-state-backup";
  version: 1;
  createdAt: string;
  files: StateBackupFile[];
  exclusions: string[];
}

interface ArchiveHeader {
  manifest: StateBackupManifest;
  sha256: string;
}

export interface BackupOptions {
  waitMs?: number;
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isExcluded(relativePath: string): boolean {
  if (EXCLUDED_PATHS.has(relativePath)) return true;
  if (EXCLUDED_TREES.some((tree) => relativePath === tree || relativePath.startsWith(`${tree}/`))) return true;
  const basename = path.posix.basename(relativePath);
  return basename.endsWith(".lock") || basename.endsWith(".tmp");
}

function isIncluded(relativePath: string): boolean {
  return INCLUDED_ROOTS.some((root) => relativePath === root || relativePath.startsWith(`${root}/`));
}

function assertArchivePath(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\") || value.includes("\0")) {
    throw new Error("Backup contains an unsafe path.");
  }
  const segments = value.split("/");
  if (value.startsWith("/") || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Backup contains a path that escapes its state root.");
  }
  if (!isIncluded(value) || isExcluded(value)) {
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

async function inventory(root: string): Promise<{ files: StateBackupFile[]; overrides: Map<string, Buffer> }> {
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
    files.push({ path: relativePath, size, sha256: hash.digest("hex") });
  }
  if (files.length > MAX_MANIFEST_ENTRIES) throw new Error("State contains too many files to back up safely.");
  return { files, overrides };
}

async function writeAll(file: Awaited<ReturnType<typeof open>>, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const result = await file.write(bytes, offset, bytes.length - offset, null);
    if (result.bytesWritten === 0) throw new Error("Could not finish writing the backup archive.");
    offset += result.bytesWritten;
  }
}

async function writePayloadFile(
  destination: Awaited<ReturnType<typeof open>>,
  sourcePath: string,
  expected: StateBackupFile,
  override?: Buffer
): Promise<void> {
  const hash = createHash("sha256");
  let size = 0;
  const chunks = override ? [override] : createReadStream(sourcePath);
  for await (const chunk of chunks) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    await writeAll(destination, bytes);
    hash.update(bytes);
    size += bytes.length;
  }
  if (size !== expected.size || hash.digest("hex") !== expected.sha256) {
    throw new Error(`File changed while the backup was being written: ${expected.path}`);
  }
}

async function realpathOfNearestAncestor(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

async function assertArchiveOutsideRoot(root: string, archivePath: string): Promise<void> {
  const realRoot = await realpath(root);
  const resolvedArchive = await realpathOfNearestAncestor(archivePath);
  const relative = path.relative(realRoot, resolvedArchive);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("The backup archive must be stored outside the state root.");
  }
}

async function writeArchive(
  root: string,
  archivePath: string,
  manifest: StateBackupManifest,
  overrides: Map<string, Buffer>
): Promise<void> {
  await assertArchiveOutsideRoot(root, archivePath);
  await mkdir(path.dirname(archivePath), { recursive: true });
  const header = Buffer.from(JSON.stringify({ manifest, sha256: digest(JSON.stringify(manifest)) } satisfies ArchiveHeader));
  if (header.length > MAX_HEADER_BYTES) throw new Error("Backup manifest is too large.");
  const headerPrefix = Buffer.alloc(MAGIC.length + 4);
  MAGIC.copy(headerPrefix);
  headerPrefix.writeUInt32BE(header.length, MAGIC.length);
  const tempPath = `${archivePath}.${process.pid}.${randomUUID()}.tmp`;
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    output = await open(tempPath, "wx", 0o600);
    await writeAll(output, headerPrefix);
    await writeAll(output, header);
    for (const file of manifest.files) {
      await writePayloadFile(output, path.join(root, ...file.path.split("/")), file, overrides.get(file.path));
    }
    const finalInventory = await inventory(root);
    if (JSON.stringify(finalInventory.files) !== JSON.stringify(manifest.files)) {
      throw new Error("State inventory changed while the backup was being written.");
    }
    await output.sync();
    await output.close();
    output = undefined;
    await verifyStateBackup(tempPath);
    // link() is atomic and refuses to replace an archive another invocation created.
    await link(tempPath, archivePath);
  } finally {
    await output?.close().catch(() => {});
    await rm(tempPath, { force: true });
  }
}

/** Create a portable archive after cooperating writers have drained. */
export async function createStateBackup(
  root: string,
  archivePath: string,
  options: BackupOptions = {}
): Promise<StateBackupManifest> {
  const release = await acquireStateBackupLock(root, options);
  try {
    const snapshot = await inventory(root);
    const manifest: StateBackupManifest = {
      format: "mission-control-state-backup",
      version: 1,
      createdAt: new Date().toISOString(),
      files: snapshot.files,
      exclusions: [...EXCLUSIONS]
    };
    await writeArchive(root, path.resolve(archivePath), manifest, snapshot.overrides);
    return manifest;
  } finally {
    await release();
  }
}

async function readExact(file: Awaited<ReturnType<typeof open>>, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await file.read(buffer, offset, buffer.length - offset, position + offset);
    if (result.bytesRead === 0) throw new Error("Backup archive is truncated.");
    offset += result.bytesRead;
  }
}

async function readHeader(filePath: string): Promise<{ file: Awaited<ReturnType<typeof open>>; manifest: StateBackupManifest; payloadOffset: number; fileSize: number }> {
  const file = await open(filePath, "r");
  try {
    const info = await file.stat();
    const prefix = Buffer.alloc(MAGIC.length + 4);
    await readExact(file, prefix, 0);
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Unsupported backup archive format.");
    const headerSize = prefix.readUInt32BE(MAGIC.length);
    if (headerSize === 0 || headerSize > MAX_HEADER_BYTES) throw new Error("Backup manifest size is invalid.");
    const rawHeader = Buffer.alloc(headerSize);
    await readExact(file, rawHeader, prefix.length);
    let envelope: ArchiveHeader;
    try {
      envelope = JSON.parse(rawHeader.toString("utf8")) as ArchiveHeader;
    } catch {
      throw new Error("Backup manifest is invalid JSON.");
    }
    const manifest = envelope.manifest;
    if (!manifest || manifest.format !== "mission-control-state-backup" || manifest.version !== 1) {
      throw new Error("Unsupported backup manifest version.");
    }
    if (envelope.sha256 !== digest(JSON.stringify(manifest))) throw new Error("Backup manifest checksum does not match.");
    if (!Array.isArray(manifest.files) || manifest.files.length > MAX_MANIFEST_ENTRIES) {
      throw new Error("Backup manifest file list is invalid.");
    }
    const seen = new Set<string>();
    let expectedSize = prefix.length + headerSize;
    for (const item of manifest.files) {
      assertArchivePath(item?.path);
      if (seen.has(item.path)) throw new Error(`Backup manifest repeats a path: ${item.path}`);
      seen.add(item.path);
      if (!Number.isSafeInteger(item.size) || item.size < 0 || !/^[0-9a-f]{64}$/.test(item.sha256)) {
        throw new Error(`Backup entry metadata is invalid: ${item.path}`);
      }
      expectedSize += item.size;
      if (!Number.isSafeInteger(expectedSize)) throw new Error("Backup archive is too large to address safely.");
    }
    if (expectedSize !== info.size) throw new Error("Backup archive length does not match its manifest.");
    return { file, manifest, payloadOffset: prefix.length + headerSize, fileSize: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function extractEntry(
  archive: Awaited<ReturnType<typeof open>>,
  stageRoot: string,
  item: StateBackupFile,
  position: number
): Promise<number> {
  const target = path.join(stageRoot, ...item.path.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  const output = await open(target, "wx", 0o600);
  const hash = createHash("sha256");
  let remaining = item.size;
  let cursor = position;
  try {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (remaining > 0) {
      const length = Math.min(buffer.length, remaining);
      const result = await archive.read(buffer, 0, length, cursor);
      if (result.bytesRead === 0) throw new Error(`Backup file is truncated: ${item.path}`);
      const bytes = buffer.subarray(0, result.bytesRead);
      hash.update(bytes);
      await writeAll(output, bytes);
      remaining -= result.bytesRead;
      cursor += result.bytesRead;
    }
    await output.sync();
  } finally {
    await output.close();
  }
  if (hash.digest("hex") !== item.sha256) throw new Error(`Backup checksum failed for ${item.path}.`);
  return cursor;
}

async function publishStage(stageRoot: string, targetRoot: string): Promise<void> {
  let existing = false;
  try {
    const info = await lstat(targetRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Restore destination must be a directory.");
    const contents = await readdir(targetRoot);
    if (contents.length) throw new Error("Restore requires an empty destination root.");
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!existing) {
    await rename(stageRoot, targetRoot);
    return;
  }

  const emptyPath = `${targetRoot}.empty-${randomUUID()}`;
  await rename(targetRoot, emptyPath);
  try {
    await rename(stageRoot, targetRoot);
  } catch (error) {
    await rename(emptyPath, targetRoot).catch(() => {});
    throw error;
  }
  await rmdir(emptyPath);
}

async function assertFreshDestination(targetRoot: string): Promise<void> {
  try {
    const info = await lstat(targetRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Restore destination must be a non-symlink directory.");
    if ((await readdir(targetRoot)).length) throw new Error("Restore requires an empty destination root.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Validate a complete archive without publishing any files. */
export async function verifyStateBackup(archivePath: string): Promise<StateBackupManifest> {
  const { file, manifest } = await readHeader(archivePath);
  try {
    let position = MAGIC.length + 4;
    const prefix = Buffer.alloc(4);
    await readExact(file, prefix, MAGIC.length);
    position += prefix.readUInt32BE(0);
    for (const item of manifest.files) {
      const hash = createHash("sha256");
      let remaining = item.size;
      while (remaining > 0) {
        const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
        const result = await file.read(buffer, 0, buffer.length, position);
        if (result.bytesRead === 0) throw new Error(`Backup file is truncated: ${item.path}`);
        hash.update(buffer.subarray(0, result.bytesRead));
        position += result.bytesRead;
        remaining -= result.bytesRead;
      }
      if (hash.digest("hex") !== item.sha256) throw new Error(`Backup checksum failed for ${item.path}.`);
    }
    if (position !== (await file.stat()).size) throw new Error("Backup archive has trailing content.");
    return manifest;
  } finally {
    await file.close();
  }
}

/** Restore verified data into a fresh root. In-flight automation is made inert for operator review. */
export async function restoreStateBackup(
  archivePath: string,
  targetRoot: string
): Promise<StateBackupManifest> {
  const requestedTarget = path.resolve(targetRoot);
  try {
    if ((await lstat(requestedTarget)).isSymbolicLink()) throw new Error("Restore destination must not be a symbolic link.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const target = path.join(await realpath(path.dirname(requestedTarget)).catch(async () => {
    await mkdir(path.dirname(requestedTarget), { recursive: true });
    return realpath(path.dirname(requestedTarget));
  }), path.basename(requestedTarget));
  await assertFreshDestination(target);
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  const existingStage = `${target}.restore-${process.pid}-${randomUUID()}`;
  const { file, manifest, payloadOffset, fileSize } = await readHeader(archivePath);
  const restoreLock = `${target}.restore.lock`;
  const restoreOwner = randomUUID();
  let restoreLockCreated = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(restoreLock, `${JSON.stringify({ pid: process.pid, owner: restoreOwner })}\n`, { flag: "wx", mode: 0o600 });
      restoreLockCreated = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        await file.close();
        throw error;
      }
      let stale = false;
      let observedContents = "";
      try {
        observedContents = await readFile(restoreLock, "utf8");
        const metadata = JSON.parse(observedContents) as { pid?: unknown };
        if (typeof metadata.pid === "number") {
          try { process.kill(metadata.pid, 0); }
          catch (pidError) { stale = (pidError as NodeJS.ErrnoException).code !== "EPERM"; }
        }
      } catch {
        try { stale = Date.now() - (await stat(restoreLock)).mtimeMs > 30_000; }
        catch { stale = true; }
      }
      if (!stale || attempt !== 0) {
        await file.close();
        throw new Error("Another restore is already targeting this destination.");
      }
      await withBackupLockReclaim(restoreLock, async () => {
        const currentContents = await readFile(restoreLock, "utf8").catch(() => "");
        if (currentContents !== observedContents) return false;
        await rm(restoreLock, { force: true });
        return true;
      });
    }
  }
  if (!restoreLockCreated) { await file.close(); throw new Error("Another restore is already targeting this destination."); }
  try {
    await mkdir(existingStage, { recursive: false, mode: 0o700 });
    let position = payloadOffset;
    for (const item of manifest.files) position = await extractEntry(file, existingStage, item, position);
    if (position !== fileSize) throw new Error("Backup archive has trailing content.");
    await validateRestoredJson(existingStage);
    await normalizeRestoredWork(existingStage);
    await publishStage(existingStage, target);
    return manifest;
  } catch (error) {
    await rm(existingStage, { recursive: true, force: true });
    throw error;
  } finally {
    await file.close();
    const lockContents = await readFile(restoreLock, "utf8").catch(() => "");
    if (lockContents.includes(restoreOwner)) await rm(restoreLock, { force: true });
  }
}

export { acquireStateBackupLock, acquireStateWriteLease, runInStateWriteContext, withStateWriteLease } from "./coordination.ts";
export { BACKUP_EXCLUSIVE_LOCK_PATH } from "./coordination.ts";
