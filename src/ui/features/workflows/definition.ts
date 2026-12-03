import type { WorkflowDefinition, WorkflowStep, WorkflowStepKind } from "../../../core/workflows/types.ts";
import type { StepPatch } from "./options.js";

/** Pure edits on a workflow definition, used by the stage, settings and YAML dialogs. */

export function emptyWorkflow(): WorkflowDefinition {
  return {
    id: "new-workflow",
    name: "New workflow",
    initial: "start",
    defaults: { author: "claude", reviewer: "claude" },
    steps: {
      start: { id: "start", kind: "agent_turn", agent: "author", approval: "required", next: "done" },
      done: { id: "done", kind: "terminal", agent: "none", approval: "none" }
    }
  };
}

function terminalStepId(def: WorkflowDefinition): string | undefined {
  return Object.entries(def.steps).find(([, step]) => step.kind === "terminal")?.[0];
}

/** Apply a patch; a value of `undefined` clears the field. */
export function patchStep(def: WorkflowDefinition, id: string, patch: StepPatch): WorkflowDefinition {
  const current = def.steps[id];
  if (!current) return def;
  const next: WorkflowStep = { ...current };
  const bag = next as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete bag[key];
    else bag[key] = value;
  }
  return { ...def, steps: { ...def.steps, [id]: next } };
}

/** Change a step's kind; terminal steps lose their edges, others get a default edge to the terminal. */
export function changeKind(def: WorkflowDefinition, id: string, kind: WorkflowStepKind): WorkflowDefinition {
  const step = def.steps[id];
  if (!step) return def;
  if (kind === "terminal") {
    const { next: _next, branch: _branch, parallel: _parallel, ...rest } = step;
    void _next;
    void _branch;
    void _parallel;
    return { ...def, steps: { ...def.steps, [id]: { ...rest, kind } } };
  }
  const hasEdge = Boolean(step.next || step.branch || step.parallel);
  const fallbackTarget = terminalStepId(def);
  const next = !hasEdge && fallbackTarget ? fallbackTarget : step.next;
  return { ...def, steps: { ...def.steps, [id]: { ...step, kind, ...(next ? { next } : {}) } } };
}

/**
 * Add a step. With an anchor that has a linear `next`, splice it in
 * (anchor -> new -> old next); otherwise point it at the terminal step.
 */
export function addStep(def: WorkflowDefinition, anchorId?: string): { def: WorkflowDefinition; id: string } {
  let n = 1;
  while (def.steps[`step-${n}`]) n++;
  const id = `step-${n}`;
  const anchor = anchorId ? def.steps[anchorId] : undefined;
  if (anchor && anchorId && anchor.next) {
    const step: WorkflowStep = { id, kind: "agent_turn", agent: "author", approval: "required", next: anchor.next };
    return { def: { ...def, steps: { ...def.steps, [id]: step, [anchorId]: { ...anchor, next: id } } }, id };
  }
  const target = terminalStepId(def);
  const step: WorkflowStep = {
    id,
    kind: "agent_turn",
    agent: "author",
    approval: "required",
    ...(target ? { next: target } : {})
  };
  return { def: { ...def, steps: { ...def.steps, [id]: step } }, id };
}

/** Remove a step and every edge that points at it. */
export function removeStep(def: WorkflowDefinition, id: string): WorkflowDefinition {
  const steps: Record<string, WorkflowStep> = {};
  for (const [stepId, step] of Object.entries(def.steps)) {
    if (stepId === id) continue;
    const next: WorkflowStep = { ...step };
    if (next.next === id) delete next.next;
    if (next.join === id) delete next.join;
    if (next.parallel) {
      const filtered = next.parallel.filter((p) => p !== id);
      if (filtered.length) next.parallel = filtered;
      else delete next.parallel;
    }
    if (next.branch) {
      const branch = { ...next.branch };
      for (const [event, target] of Object.entries(branch)) {
        if (target === id) delete branch[event];
      }
      if (Object.keys(branch).length) next.branch = branch;
      else delete next.branch;
    }
    steps[stepId] = next;
  }
  const initial = def.initial === id ? (Object.keys(steps)[0] ?? "") : def.initial;
  return { ...def, steps, initial };
}
