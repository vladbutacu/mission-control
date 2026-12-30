import { deliveryTarget, type DeliveryTarget } from "../merge-request/delivery.ts";
import crypto from "node:crypto";
import { validateBudgetPolicy, type BudgetPolicy } from "../tasks/execution-budget.ts";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { execSync } from "node:child_process";
import { commitProjectRemoval } from "./removal.ts";

import { projectFiles } from "../../memory/project-identity.ts";
import { withStateWriteLease } from "../backup/coordination.ts";
import { setGitSignoff } from "../infra/git.ts";
import { readJsonFile, writeJsonFile, ensureDir, withFileLock } from "../infra/fs.ts";
import { ensureRepositoryReady } from "../bootstrap/repository.ts";
import { containedPath } from "../paths/contained.ts";
import { repointProjectTasks } from "../tasks/store.ts";
import { normalizeRepositoryUrl } from "../../connectors/repo-bind.ts";

export interface ProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  repositoryUrl?: string;
  bindingGeneration?: string;
  requireSourceBinding?: boolean;
  delivery?: DeliveryTarget;
  executionBudget?: BudgetPolicy;
  status: "active" | "paused";
  createdAt: string;
  updatedAt: string;
  lastSeenAt?: string;
}

export interface OnboardProjectInput {
  repoPath: string;
  repositoryUrl?: string;
  name?: string;
}

export interface UpdateProjectInput {
  delivery?: DeliveryTarget | null;
  executionBudget?: BudgetPolicy | null;
  dcoSignoff?: boolean;
  name?: string;
  status?: "active" | "paused";
  repoPath?: string;
  repositoryUrl?: string;
}

function projectsPath(root: string): string {
  return path.join(root, "data", "state", "projects.json");
}

export function withProjectRegistryLock<T>(root: string, operation: () => T | Promise<T>): Promise<T> {
  return withFileLock(root, projectsPath(root), operation);
}

export function projectDir(root: string, projectId: string): string {
  const dir = containedPath(path.join(root, "data", "state", "projects"), projectId);
  if (!dir) {
    throw new Error(`Project id escapes the projects directory: ${projectId}`);
  }
  return dir;
}

function now(): string {
  return new Date().toISOString();
}

export function resolveGitTopLevel(repoPath: string): string | null {
  try {
    const result = execSync("git rev-parse --show-toplevel", {
      cwd: repoPath,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    }).trim();
    return path.resolve(result);
  } catch {
    return null;
  }
}

export async function readStoredProjects(root: string): Promise<ProjectRecord[]> {
  return readJsonFile<ProjectRecord[]>(root, projectsPath(root), []);
}

export async function readStoredProjectsStrict(root: string): Promise<ProjectRecord[]> {
  let contents: string;
  try {
    contents = await readFile(projectsPath(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const value: unknown = JSON.parse(contents);
  if (!Array.isArray(value) || value.some(project => !project || typeof project !== "object" ||
    typeof project.id !== "string" || typeof project.name !== "string" || typeof project.repoPath !== "string" ||
    (project.status !== "active" && project.status !== "paused") ||
    typeof project.createdAt !== "string" || typeof project.updatedAt !== "string")) {
    throw new Error("Invalid project registry.");
  }
  return value as ProjectRecord[];
}

export async function listProjects(root: string): Promise<ProjectRecord[]> {
  await ensureRepositoryReady(root);
  return readStoredProjects(root);
}

export async function getProject(root: string, projectId: string): Promise<ProjectRecord | undefined> {
  const projects = await listProjects(root);
  return projects.find((p) => p.id === projectId);
}

function isNestedPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function validateRepositoryLink(value: string, projects: ProjectRecord[], projectId?: string): string | undefined {
  const repositoryUrl = normalizeRepositoryUrl(value);
  if (!repositoryUrl) return;
  const existing = projects.find(project => project.id !== projectId
    && project.repositoryUrl?.toLowerCase() === repositoryUrl.toLowerCase());
  if (existing) {
    throw new Error(`Repository is already linked to project "${existing.name}".`);
  }
  return repositoryUrl;
}

export async function onboardProject(root: string, input: OnboardProjectInput): Promise<ProjectRecord> {
  const normalized = resolveGitTopLevel(input.repoPath);
  if (!normalized) {
    throw new Error(`Path does not resolve to a git worktree: ${input.repoPath}`);
  }

  return withProjectRegistryLock(root, () => registerProjectLocked(root, input, normalized));
}

// Caller holds the project registry lock across preview validation and registration.
export async function registerProjectLocked(root: string, input: OnboardProjectInput, normalized: string, requireSourceBinding = false): Promise<ProjectRecord> {
  const projects = await listProjects(root);

  const existing = projects.find((p) => p.repoPath === normalized);
  if (existing) {
    throw new Error(`Repo already registered as project "${existing.name}" (${existing.id}).`);
  }

  for (const p of projects) {
    if (isNestedPath(p.repoPath, normalized) || isNestedPath(normalized, p.repoPath)) {
      throw new Error(`Path is nested with existing project "${p.name}" (${p.repoPath}).`);
    }
  }

  const repositoryUrl = input.repositoryUrl === undefined ? undefined : validateRepositoryLink(input.repositoryUrl, projects);
  const id = `proj-${crypto.randomUUID()}`;
  const timestamp = now();
  const folderName = path.basename(normalized);
  const record: ProjectRecord = {
    id,
    name: input.name?.trim() || folderName,
    repoPath: normalized,
    bindingGeneration: crypto.randomUUID(),
    ...(requireSourceBinding && { requireSourceBinding }),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp
  };

  const dir = projectDir(root, id);
  await ensureDir(root, dir);

  await writeJsonFile(root, projectsPath(root), [...projects, record]);
  return record;
}

export async function updateProject(root: string, projectId: string, input: UpdateProjectInput): Promise<ProjectRecord> {
  return withProjectRegistryLock(root, async () => {
    const projects = await listProjects(root);
    const index = projects.findIndex((p) => p.id === projectId);
    if (index === -1) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const current = projects[index]!;

    // A repoint resolves the new path to its git top-level (same normalization as
    // onboarding) and validates it against the other projects. Empty/whitespace
    // is treated as "not provided" so callers can patch name/status alone.
    const requestedRepoPath = input.repoPath?.trim() || undefined;
    let normalizedRepoPath: string | undefined;
    if (requestedRepoPath) {
      const resolved = resolveGitTopLevel(requestedRepoPath);
      if (resolved === null) {
        throw new Error(`Path does not resolve to a git worktree: ${input.repoPath}`);
      }
      normalizedRepoPath = resolved;
    }
    if (normalizedRepoPath !== undefined && normalizedRepoPath !== current.repoPath) {
      for (const p of projects) {
        if (p.id === projectId) continue;
        if (p.repoPath === normalizedRepoPath) {
          throw new Error(`Repo already registered as project "${p.name}" (${p.id}).`);
        }
        if (isNestedPath(p.repoPath, normalizedRepoPath) || isNestedPath(normalizedRepoPath, p.repoPath)) {
          throw new Error(`Path is nested with existing project "${p.name}" (${p.repoPath}).`);
        }
      }
    }

    projects[index] = {
      ...current,
      ...(input.name !== undefined ? { name: input.name.trim() || current.name } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(normalizedRepoPath !== undefined ? { repoPath: normalizedRepoPath } : {}),
      updatedAt: now()
    };
    const record = projects[index]!;
    if (input.delivery !== undefined) {
      if (input.delivery === null) delete record.delivery;
      else record.delivery = deliveryTarget(input.delivery);
    }
    if (input.executionBudget !== undefined) {
      if (input.executionBudget === null) delete record.executionBudget;
      else record.executionBudget = validateBudgetPolicy(input.executionBudget);
    }
    if (input.repositoryUrl !== undefined) {
      const repositoryUrl = validateRepositoryLink(input.repositoryUrl, projects, projectId);
      if (repositoryUrl) record.repositoryUrl = repositoryUrl;
      else delete record.repositoryUrl;
    }
    if (record.repoPath !== current.repoPath || record.repositoryUrl !== current.repositoryUrl) {
      record.bindingGeneration = crypto.randomUUID();
    }
    if (input.dcoSignoff !== undefined) {
      if (record.repoPath !== current.repoPath) throw new Error("Save the new project path before changing DCO sign-off.");
      if (resolveGitTopLevel(record.repoPath) !== record.repoPath) throw new Error("The registered Git checkout is unavailable.");
      await setGitSignoff(record.repoPath, input.dcoSignoff);
    }
    await writeJsonFile(root, projectsPath(root), projects);
    if (record.repoPath !== current.repoPath) {
      await repointProjectTasks(root, projectId, current.repoPath, record.repoPath);
    }
    return record;
  });
}

export async function removeProject(root: string, projectId: string): Promise<void> {
  await withStateWriteLease(root, "remove project", () => withProjectRegistryLock(root, async () => {
    const projects = await listProjects(root);
    const remaining = projects.filter((p) => p.id !== projectId);
    if (remaining.length === projects.length) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const { identity } = projectFiles(root, projectId);
    await withFileLock(root, identity, () => commitProjectRemoval(root, projectId,
      () => writeJsonFile(root, projectsPath(root), remaining)));
  }));
}
