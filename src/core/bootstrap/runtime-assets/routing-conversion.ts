import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isScalar, parseDocument, type Document } from "yaml";

import { readJsonFile } from "../../infra/fs.ts";
import { withRuntimeAssetMutationLock } from "./mutation-lock.ts";
import { builtinAgentConfigBundle } from "../../agents/config/templates.ts";
import { validateWorkflow } from "../../workflows/validate.ts";
import { workflowsDir } from "../../workflows/paths.ts";
import { resetWorkflowCache } from "../../workflows/cache.ts";
import type { WorkflowDefinition } from "../../workflows/types.ts";
import type { StageAgentOverrides } from "../../agents/stage-agents.ts";
import type { StageModelPoolOverrides } from "../../agents/stage-model-pools.ts";

const STAGE_AGENTS_PATH = "data/state/stage-agents.json";
const STAGE_MODEL_POOLS_PATH = "data/state/stage-model-pools.json";
const AGENT_CONFIG_PATH = "data/state/agent-config.json";

export interface WorkflowRoutingMigrationChange {
  path: string;
  stageId?: string;
  from: string;
  to: "author" | "reviewer" | "auto";
  reason: string;
}

export interface PreservedWorkflowPin {
  stageId: string;
  agent?: string;
  modelPoolId?: string;
  ambiguousLegacy?: boolean;
}

export interface WorkflowRoutingMigrationPreviewEntry {
  workflowId: string;
  name: string;
  sourceHash: string;
  changes: WorkflowRoutingMigrationChange[];
  preservedPins: PreservedWorkflowPin[];
}

export interface WorkflowRoutingMigrationPreview {
  workflows: WorkflowRoutingMigrationPreviewEntry[];
  errors: Array<{ workflowId: string; message: string }>;
}

export interface WorkflowRoutingMigrationSelection {
  workflowId: string;
  sourceHash: string;
  paths: string[];
}

export interface WorkflowRoutingMigrationApplyResult {
  converted: Array<{ workflowId: string; paths: string[] }>;
}

export class WorkflowRoutingMigrationError extends Error {
  readonly status: 400 | 409;
  readonly staleWorkflowIds: string[];

  constructor(
    message: string,
    status: 400 | 409,
    staleWorkflowIds: string[] = []
  ) {
    super(message);
    this.name = "WorkflowRoutingMigrationError";
    this.status = status;
    this.staleWorkflowIds = staleWorkflowIds;
  }
}

interface WorkflowFile {
  path: string;
  source: string;
  workflow: WorkflowDefinition;
  sourceHash: string;
  changes: WorkflowRoutingMigrationChange[];
}

function hashText(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

function pointerSegment(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

function toolIds(): Set<string> {
  const config = builtinAgentConfigBundle();
  return new Set(config.tools.map((tool) => tool.id));
}

async function configuredToolIds(root: string): Promise<Set<string>> {
  const ids = toolIds();
  const stored = await readJsonFile<unknown>(root, AGENT_CONFIG_PATH, null);
  if (!stored || typeof stored !== "object" || !Array.isArray((stored as { tools?: unknown }).tools)) return ids;
  for (const tool of (stored as { tools: unknown[] }).tools) {
    if (tool && typeof tool === "object" && typeof (tool as { id?: unknown }).id === "string") {
      ids.add((tool as { id: string }).id);
    }
  }
  return ids;
}

function parseWorkflow(source: string, workflowId: string): WorkflowDefinition {
  const doc = parseDocument(source, { keepSourceTokens: true, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) {
    const issue = doc.errors[0] ?? doc.warnings[0];
    throw new WorkflowRoutingMigrationError(`Workflow YAML is ambiguous: ${issue?.message ?? "parse error"}`, 400);
  }
  const value = doc.toJS();
  const workflow = validateWorkflow(value);
  if (workflow.id !== workflowId) {
    throw new WorkflowRoutingMigrationError(`Workflow file "${workflowId}" declares id "${workflow.id}".`, 400);
  }
  return workflow;
}

function providerChanges(workflow: WorkflowDefinition, tools: Set<string>): WorkflowRoutingMigrationChange[] {
  const changes: WorkflowRoutingMigrationChange[] = [];
  for (const [stageId, step] of Object.entries(workflow.steps)) {
    if (!tools.has(step.agent)) continue;
    const to = step.kind === "review" ? "reviewer" : "author";
    changes.push({
      path: `/steps/${pointerSegment(stageId)}/agent`,
      stageId,
      from: step.agent,
      to,
      reason: step.kind === "review" ? "review stage" : "author stage"
    });
  }
  for (const role of ["author", "reviewer"] as const) {
    const current = workflow.defaults[role];
    if (!tools.has(current)) continue;
    changes.push({
      path: `/defaults/agents/${role}`,
      from: current,
      to: "auto",
      reason: `${role} workflow default`
    });
  }
  return changes;
}

async function filesIn(root: string): Promise<Map<string, string>> {
  const directory = workflowsDir(root);
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const namesById = new Map<string, string[]>();
  for (const file of entries) {
    if (!file.isFile()) continue;
    const entry = file.name;
    if (!entry.endsWith(".yml") && !entry.endsWith(".yaml")) continue;
    const id = entry.replace(/\.ya?ml$/, "");
    if (id === "ticket") continue;
    namesById.set(id, [...(namesById.get(id) ?? []), entry]);
  }
  const files = new Map<string, string>();
  for (const [id, names] of namesById) {
    if (names.length !== 1) {
      throw new WorkflowRoutingMigrationError(`Workflow "${id}" has multiple YAML files.`, 400);
    }
    files.set(id, path.join(directory, names[0]!));
  }
  return files;
}

function stagePins(
  workflowId: string,
  workflow: WorkflowDefinition,
  changes: WorkflowRoutingMigrationChange[],
  agents: StageAgentOverrides,
  pools: StageModelPoolOverrides
): PreservedWorkflowPin[] {
  const stages = new Set<string>();
  for (const change of changes) {
    if (change.stageId) stages.add(change.stageId);
    else {
      const role = change.path.endsWith("/author") ? "author" : "reviewer";
      for (const [stageId, step] of Object.entries(workflow.steps)) {
        if (step.agent === role) stages.add(stageId);
      }
    }
  }
  return [...stages].flatMap((stageId) => {
    const key = `${workflowId}:${stageId}`;
    const agent = agents.overrides?.[key] ?? agents.ambiguousLegacy?.[stageId] ?? agents.overrides?.[stageId];
    const modelPoolId = pools.overrides?.[key] ?? pools.ambiguousLegacy?.[stageId] ?? pools.overrides?.[stageId];
    const ambiguousLegacy = Boolean(agents.ambiguousLegacy?.[stageId] || agents.overrides?.[stageId] ||
      pools.ambiguousLegacy?.[stageId] || pools.overrides?.[stageId]);
    return agent || modelPoolId
      ? [{ stageId, ...(agent ? { agent } : {}), ...(modelPoolId ? { modelPoolId } : {}), ...(ambiguousLegacy ? { ambiguousLegacy: true } : {}) }]
      : [];
  });
}

async function inspectWorkflow(
  workflowId: string,
  filePath: string,
  tools: Set<string>
): Promise<WorkflowFile> {
  const source = await readFile(filePath, "utf8");
  const workflow = parseWorkflow(source, workflowId);
  return {
    path: filePath,
    source,
    workflow,
    sourceHash: hashText(source),
    changes: providerChanges(workflow, tools)
  };
}

export async function previewWorkflowRoutingMigration(
  root: string,
  selectedIds?: string[]
): Promise<WorkflowRoutingMigrationPreview> {
  if (selectedIds && (selectedIds.length > 100 || !selectedIds.every((id) => typeof id === "string" && id.length > 0))) {
    throw new WorkflowRoutingMigrationError("Select no more than 100 valid workflow IDs.", 400);
  }
  const files = await filesIn(root);
  const ids = selectedIds ? [...new Set(selectedIds)].sort() : [...files.keys()].sort();
  const unknown = ids.filter((id) => !files.has(id));
  if (unknown.length) throw new WorkflowRoutingMigrationError(`Unknown workflow IDs: ${unknown.join(", ")}.`, 400);
  const [tools, agents, pools] = await Promise.all([
    configuredToolIds(root),
    readJsonFile<StageAgentOverrides>(root, STAGE_AGENTS_PATH, { overrides: {} }),
    readJsonFile<StageModelPoolOverrides>(root, STAGE_MODEL_POOLS_PATH, { overrides: {} })
  ]);
  const result: WorkflowRoutingMigrationPreview = { workflows: [], errors: [] };
  for (const workflowId of ids) {
    try {
      const file = await inspectWorkflow(workflowId, files.get(workflowId)!, tools);
      if (file.changes.length === 0) continue;
      result.workflows.push({
        workflowId,
        name: file.workflow.name,
        sourceHash: file.sourceHash,
        changes: file.changes,
        preservedPins: stagePins(workflowId, file.workflow, file.changes, agents, pools)
      });
    } catch (error) {
      result.errors.push({
        workflowId,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return result;
}

function scalarRange(doc: Document, pointer: string): [number, number] {
  const segments = pointer.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  const node = doc.getIn(segments, true);
  if (!isScalar(node) || typeof node.value !== "string" || !node.range) {
    throw new WorkflowRoutingMigrationError(`Selected workflow value "${pointer}" is not a plain scalar.`, 400);
  }
  return [node.range[0], node.range[1]];
}

function convertedSource(source: string, workflowId: string, changes: WorkflowRoutingMigrationChange[], selected: Set<string>): string {
  const doc = parseDocument(source, { keepSourceTokens: true, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new WorkflowRoutingMigrationError("Workflow YAML is ambiguous.", 400);
  const replacements = changes
    .filter((change) => selected.has(change.path))
    .map((change) => ({ range: scalarRange(doc, change.path), value: change.to, path: change.path }))
    .sort((a, b) => b.range[0] - a.range[0]);
  let result = source;
  for (const replacement of replacements) {
    const [start, end] = replacement.range;
    result = `${result.slice(0, start)}${replacement.value}${result.slice(end)}`;
  }
  parseWorkflow(result, workflowId);
  return result;
}

async function atomicReplaceText(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tempDir = await mkdtemp(path.join(dir, ".workflow-route-"));
  const tempPath = path.join(tempDir, path.basename(filePath));
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export interface WorkflowRoutingMigrationFileOps {
  atomicReplaceText?: (filePath: string, content: string) => Promise<void>;
}

async function applyWorkflowRoutingMigrationUnlocked(
  root: string,
  selections: WorkflowRoutingMigrationSelection[],
  replaceText: typeof atomicReplaceText
): Promise<WorkflowRoutingMigrationApplyResult> {
  if (!Array.isArray(selections) || selections.length === 0 || selections.length > 100) {
    throw new WorkflowRoutingMigrationError("Select between 1 and 100 workflows.", 400);
  }
  const ids = selections.map((entry) => entry.workflowId);
  if (new Set(ids).size !== ids.length) throw new WorkflowRoutingMigrationError("A workflow may appear only once.", 400);
  const files = await filesIn(root);
  const unknown = ids.filter((id) => !files.has(id));
  if (unknown.length) throw new WorkflowRoutingMigrationError(`Unknown workflow IDs: ${unknown.join(", ")}.`, 400);
  const tools = await configuredToolIds(root);
  const inspected: Array<{ selection: WorkflowRoutingMigrationSelection; file: WorkflowFile; next: string }> = [];
  const staleWorkflowIds: string[] = [];

  for (const selection of selections) {
    if (!/^[a-f0-9]{64}$/.test(selection.sourceHash) || !Array.isArray(selection.paths) || selection.paths.length === 0) {
      throw new WorkflowRoutingMigrationError("Each workflow needs a source hash and at least one selected path.", 400);
    }
    if (new Set(selection.paths).size !== selection.paths.length) {
      throw new WorkflowRoutingMigrationError(`Workflow "${selection.workflowId}" has duplicate selected paths.`, 400);
    }
    const file = await inspectWorkflow(selection.workflowId, files.get(selection.workflowId)!, tools);
    if (file.sourceHash !== selection.sourceHash) {
      staleWorkflowIds.push(selection.workflowId);
      continue;
    }
    const allowed = new Set(file.changes.map((change) => change.path));
    const unknownPaths = selection.paths.filter((path) => !allowed.has(path));
    if (unknownPaths.length) {
      throw new WorkflowRoutingMigrationError(`Workflow "${selection.workflowId}" has stale or invalid paths: ${unknownPaths.join(", ")}.`, 409);
    }
    const selected = new Set(selection.paths);
    inspected.push({
      selection,
      file,
      next: convertedSource(file.source, selection.workflowId, file.changes, selected)
    });
  }

  if (staleWorkflowIds.length) {
    throw new WorkflowRoutingMigrationError("Workflow files changed after preview. Refresh and review the preview again.", 409, staleWorkflowIds.sort());
  }

  const written: Array<(typeof inspected)[number] & { writtenHash: string }> = [];
  try {
    for (const entry of inspected) {
      const current = await readFile(entry.file.path, "utf8");
      if (hashText(current) !== entry.selection.sourceHash) {
        throw new WorkflowRoutingMigrationError("Workflow files changed during apply. Refresh and review the preview again.", 409, [entry.selection.workflowId]);
      }
      await replaceText(entry.file.path, entry.next);
      written.push({ ...entry, writtenHash: hashText(entry.next) });
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const entry of written.reverse()) {
      try {
        const current = await readFile(entry.file.path, "utf8");
        if (hashText(current) !== entry.writtenHash) {
          throw new Error(`Skipping rollback for workflow "${entry.selection.workflowId}" because its file changed after conversion.`);
        }
        await replaceText(entry.file.path, entry.file.source);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], "Workflow conversion failed and rollback was incomplete.");
    }
    throw error;
  }
  resetWorkflowCache();
  return {
    converted: inspected.map(({ selection }) => ({ workflowId: selection.workflowId, paths: selection.paths }))
  };
}

export function applyWorkflowRoutingMigration(
  root: string,
  selections: WorkflowRoutingMigrationSelection[],
  fileOps: WorkflowRoutingMigrationFileOps = {}
): Promise<WorkflowRoutingMigrationApplyResult> {
  return withRuntimeAssetMutationLock(root, () =>
    applyWorkflowRoutingMigrationUnlocked(root, selections, fileOps.atomicReplaceText ?? atomicReplaceText)
  );
}
