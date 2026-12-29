import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { withFileLock, writeJsonFile } from "../../infra/fs.ts";

export interface IsolationPolicy {
  version: 1;
  image: string;
  network: "none" | "bridge";
  credentialNames: string[];
  memoryMb: number;
  cpus: number;
  pids: number;
}

export function parseIsolationPolicy(value: unknown): IsolationPolicy {
  const p = value as Partial<IsolationPolicy> | null;
  if (!p || p.version !== 1 || typeof p.image !== "string" ||
      !/^[a-z0-9][a-z0-9._/: -]*@sha256:[a-f0-9]{64}$/.test(p.image) || /\s/.test(p.image) ||
      (p.network !== "none" && p.network !== "bridge") || !Array.isArray(p.credentialNames) ||
      p.credentialNames.length > 10 || new Set(p.credentialNames).size !== p.credentialNames.length ||
      !p.credentialNames.every(n => typeof n === "string" && /^(?:[A-Z][A-Z0-9_]*_API_KEY|[A-Z][A-Z0-9_]*_TOKEN)$/.test(n)) ||
      !Number.isSafeInteger(p.memoryMb) || p.memoryMb! < 256 || p.memoryMb! > 65536 ||
      typeof p.cpus !== "number" || !Number.isFinite(p.cpus) || p.cpus < 0.25 || p.cpus > 32 ||
      !Number.isSafeInteger(p.pids) || p.pids! < 16 || p.pids! > 4096) {
    throw new Error("Invalid isolation policy. Use a digest pinned image and explicit resource limits.");
  }
  return { version: 1, image: p.image, network: p.network, credentialNames: [...p.credentialNames],
    memoryMb: p.memoryMb!, cpus: p.cpus, pids: p.pids! };
}

export function isolationCapability(platform: NodeJS.Platform, mode: "headless" | "interactive" | "acp"): boolean {
  return (platform === "linux" || platform === "darwin") && mode === "headless";
}

export function isolationDigest(policy: IsolationPolicy): string {
  return createHash("sha256").update(JSON.stringify(parseIsolationPolicy(policy))).digest("hex");
}

function policyFile(root: string, projectId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("Invalid project ID.");
  return path.join(root, "data", "state", "projects", projectId, "isolation.json");
}

interface ApprovedIsolation { policy: IsolationPolicy; digest: string }

export async function readIsolation(root: string, projectId: string | undefined): Promise<ApprovedIsolation | undefined> {
  if (!projectId) return;
  let raw: string;
  try { raw = await readFile(policyFile(root, projectId), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const saved = JSON.parse(raw) as ApprovedIsolation;
  const policy = parseIsolationPolicy(saved.policy);
  if (saved.digest !== isolationDigest(policy)) throw new Error("Invalid approved isolation policy.");
  return { policy, digest: saved.digest };
}

export async function approveIsolation(root: string, projectId: string, policy: IsolationPolicy,
  digest: string, expected: string | null): Promise<void> {
  const normalized = parseIsolationPolicy(policy);
  if (digest !== isolationDigest(normalized)) throw new Error("Isolation proposal changed.");
  const file = policyFile(root, projectId);
  await withFileLock(root, file, async () => {
    if (((await readIsolation(root, projectId))?.digest ?? null) !== expected)
      throw new Error("Isolation policy changed. Review it again.");
    await writeJsonFile(root, file, { policy: normalized, digest });
  });
}

export async function disableIsolation(root: string, projectId: string, expected: string): Promise<void> {
  const file = policyFile(root, projectId);
  await withFileLock(root, file, async () => {
    if ((await readIsolation(root, projectId))?.digest !== expected) throw new Error("Isolation policy changed. Review it again.");
    await rm(file);
  });
}

export function isolatedDockerArgs(policy: IsolationPolicy, name: string, workspace: string, gitDir: string,
  command: string[], gitFile?: string, readOnly = false): string[] {
  for (const mount of [workspace, gitDir, ...(gitFile ? [gitFile] : [])]) {
    if (!path.isAbsolute(mount) || /[,\r\n]/.test(mount)) throw new Error("Unsafe container mount path.");
  }
  const p = parseIsolationPolicy(policy);
  return ["run", "--rm", "--pull=never", "--name", name, "--interactive", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--network=" + p.network, "--memory=" + p.memoryMb + "m",
    "--cpus=" + p.cpus, "--pids-limit=" + p.pids, "--user=65534:65534",
    "--tmpfs=/tmp:rw,nosuid,nodev,size=256m", "--env=HOME=/tmp", "--env=GIT_OPTIONAL_LOCKS=0", "--workdir=/workspace",
    "--mount", "type=bind,src=" + workspace + ",dst=/workspace" + (readOnly ? ",readonly" : ""),
    "--mount", "type=bind,src=" + gitDir + ",dst=/mc-git",
    ...(gitFile ? ["--mount", "type=bind,src=" + gitFile + ",dst=/workspace/.git"]
      : ["--mount", "type=bind,src=" + gitDir + ",dst=/workspace/.git"]),
    ...p.credentialNames.map(n => "--env=" + n), "--entrypoint", command[0]!, p.image, ...command.slice(1)];
}
