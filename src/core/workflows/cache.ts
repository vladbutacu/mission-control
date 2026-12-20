import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import { isRepositoryPrepared } from "../bootstrap/repository.ts";
import { migrateRuntimeAssets } from "../bootstrap/runtime-assets/index.ts";
import { ensureDir } from "../infra/fs.ts";
import { containedPath } from "../paths/contained.ts";
import { workflowsDir } from "./paths.ts";
import {
  DEFAULT_WORKFLOW_ID,
  type WorkflowDefinition
} from "./types.ts";
import { validateWorkflow, validateWorkflowId } from "./validate.ts";

const cachedWorkflowsByRoot = new Map<string, Map<string, WorkflowDefinition>>();

export function workflowFilePath(root: string, workflowId: string): string {
  const id = validateWorkflowId(workflowId);
  const file = containedPath(workflowsDir(root), `${id}.yml`);
  if (!file) throw new Error(`Workflow path escapes the workflow directory: ${id}`);
  return file;
}

export async function ensureWorkflowFiles(root: string): Promise<void> {
  const targetDir = workflowsDir(root);
  await ensureDir(root, targetDir);
  await rm(path.join(targetDir, "ticket.yml"), { force: true });
  if (!isRepositoryPrepared(root)) await migrateRuntimeAssets(root);
}

/**
 * Upgrade bundled workflow definitions in `root` when the runtime copy still
 * matches the last installed bundled hash. Customized workflows remain pending
 * review until an explicit reset. Returns the upgraded ids.
 */
export async function syncWorkflowFiles(root: string): Promise<string[]> {
  const result = await migrateRuntimeAssets(root);
  resetWorkflowCache();
  return result.upgraded.workflows;
}

export async function loadAllWorkflows(root: string): Promise<Map<string, WorkflowDefinition>> {
  const cached = cachedWorkflowsByRoot.get(root);
  if (cached) return cached;
  await ensureWorkflowFiles(root);
  const workflows = await readWorkflowFiles(root);
  cachedWorkflowsByRoot.set(root, workflows);
  return workflows;
}

export async function readWorkflowFiles(root: string): Promise<Map<string, WorkflowDefinition>> {
  const dir = workflowsDir(root);
  const entries = await readdir(dir);
  const workflows = new Map<string, WorkflowDefinition>();
  for (const entry of entries) {
    if (!entry.endsWith(".yml") && !entry.endsWith(".yaml")) continue;
    if (entry === "ticket.yml" || entry === "ticket.yaml") continue;
    const text = await readFile(path.join(dir, entry), "utf8");
    const workflow = validateWorkflow(parseYaml(text));
    if (workflow.id === "ticket") continue;
    workflows.set(workflow.id, workflow);
  }
  if (!workflows.has(DEFAULT_WORKFLOW_ID)) {
    throw new Error(`Default workflow "${DEFAULT_WORKFLOW_ID}" is missing.`);
  }
  for (const workflow of workflows.values()) {
    if (!workflow.supersedes) continue;
    const seen = new Set([workflow.id]);
    const ancestors: string[] = [];
    for (let id: string | undefined = workflow.supersedes; id && !seen.has(id); id = workflows.get(id)?.supersedes) {
      ancestors.push(id);
      seen.add(id);
    }
    workflow.ancestors = ancestors;
  }
  return workflows;
}

export async function loadWorkflow(root: string, workflowId: string): Promise<WorkflowDefinition> {
  const workflows = await loadAllWorkflows(root);
  const workflow = workflows.get(workflowId);
  if (!workflow) {
    throw new Error(`Unknown workflow: ${workflowId}`);
  }
  return workflow;
}

export async function loadWorkflowForNewTask(root: string, workflowId: string): Promise<WorkflowDefinition> {
  const workflows = await loadAllWorkflows(root);
  const initial = workflows.get(workflowId);
  if (!initial) throw new Error(`Unknown workflow: ${workflowId}`);
  let workflow: WorkflowDefinition = initial;
  const seen = new Set([workflow.id]);
  for (;;) {
    const id = workflow.id;
    const replacements = [...workflows.values()].filter(candidate => candidate.supersedes === id);
    if (!replacements.length) return workflow;
    const next = replacements[0]!;
    if (replacements.length > 1 || seen.has(next.id)) throw new Error(`Ambiguous workflow successor for "${id}".`);
    seen.add(next.id);
    workflow = next;
  }
}

export function resetWorkflowCache(root?: string): void {
  if (root) cachedWorkflowsByRoot.delete(root);
  else cachedWorkflowsByRoot.clear();
}
