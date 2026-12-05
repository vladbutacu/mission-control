import { parse } from "yaml";

import { stepModifiesRepo } from "../../../core/workflows/graph.ts";
import type { WorkflowStep, WorkflowStepApproval } from "../../../core/workflows/types.ts";
import { validateWorkflow } from "../../../core/workflows/validate.ts";
import { kindLabel } from "./options.js";

type DiffLine = { kind: "removed" | "added" | "context"; text: string };

const approvalLabels: Record<WorkflowStepApproval, string> = {
  required: "Approval is required",
  discretionary: "Approval may be requested",
  none: "Approval is skipped"
};

function words(id: string): string {
  return id.replace(/[_-]/g, " ");
}

function stepName(id: string): string {
  const name = words(id);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function effortLabel(effort: string | undefined, fallback: string): string {
  return effort === "xhigh" ? "Very high" : effort ? stepName(effort) : fallback;
}

function stepSettings(step: WorkflowStep) {
  const { id: _id, kind, modifiesRepo, approval, approvalFallback, agent, effort, reviewProfile, skill,
    next, branch, parallel, join, joinPolicy, ...other } = step;
  return {
    approval: approvalLabels[approval],
    fallback: approval === "discretionary" && approvalFallback === "none" ? "Continue" : "Ask for approval",
    agent: agentLabel(agent),
    effort: effortLabel(effort, "Workflow default"),
    kind: kind === "agent_turn" && modifiesRepo === false ? "Read-only agent step" : kindLabel(kind),
    writes: stepModifiesRepo(step),
    profile: reviewProfile === "code" ? "Code review" : reviewProfile ? stepName(reviewProfile) : "Default",
    skill: skill ?? "No skill",
    routing: JSON.stringify({ next, branch, parallel, join, joinPolicy }),
    other: JSON.stringify(other)
  };
}

function agentLabel(agent: string): string {
  switch (agent) {
    case "auto": return "Automatic selection";
    case "author": return "Workflow’s author";
    case "reviewer": return "Workflow’s reviewer";
    case "none": return "No agent";
    case "claude": return "Claude Code";
    case "codex": return "Codex";
    default: return agent;
  }
}

function summarize(current: string, shipped: string): string[] {
  const before = validateWorkflow(parse(current));
  const after = validateWorkflow(parse(shipped));
  const changes: string[] = [];
  function change(label: string, from: string, to: string): void {
    if (from !== to) changes.push(`${label} · ${from} → ${to}`);
  }
  change("Name", before.name, after.name);
  change("Starting step", words(before.initial), words(after.initial));
  for (const role of ["author", "reviewer"] as const) {
    change(`Default ${role}`, agentLabel(before.defaults[role]), agentLabel(after.defaults[role]));
  }
  change("Default effort", effortLabel(before.defaults.effort, "App default"), effortLabel(after.defaults.effort, "App default"));
  if (JSON.stringify(before.planReview) !== JSON.stringify(after.planReview)) {
    changes.push(before.planReview && after.planReview ? "The steps used for plan review change." :
      after.planReview ? "Adds a plan review before implementation." : "Removes the plan review before implementation.");
  }

  for (const id of new Set([...Object.keys(before.steps), ...Object.keys(after.steps)])) {
    const oldStep = before.steps[id];
    const newStep = after.steps[id];
    const step = stepName(id);
    if (!oldStep || !newStep) {
      changes.push(`${newStep ? "Adds" : "Removes"} the ${step} step.`);
      continue;
    }
    const previous = stepSettings(oldStep);
    const current = stepSettings(newStep);
    change(`${step} approval`, previous.approval, current.approval);
    change(`${step} if no approval decision is made`, previous.fallback, current.fallback);
    change(`${step} agent`, previous.agent, current.agent);
    change(`${step} effort`, previous.effort, current.effort);
    change(`${step} step type`, previous.kind, current.kind);
    if (previous.kind === current.kind && previous.writes !== current.writes) {
      changes.push(`${step} ${current.writes ? "can now modify" : "no longer modifies"} the repository.`);
    }
    change(id === "review" ? "Review profile" : `${step} review profile`, previous.profile, current.profile);
    change(`${step} skill`, previous.skill, current.skill);
    if (previous.routing !== current.routing) changes.push(`Changes what happens after the ${step} step.`);
    if (previous.other !== current.other) changes.push(`Other settings change for ${step}. See the file changes below.`);
  }
  return changes;
}

function lines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

function diffLines(current: string, shipped: string): DiffLine[] {
  const before = lines(current);
  const after = lines(shipped);
  const width = after.length + 1;
  const cells = (before.length + 1) * width;
  if (cells > 1_000_000) {
    return [
      ...before.map((text): DiffLine => ({ kind: "removed", text })),
      ...after.map((text): DiffLine => ({ kind: "added", text }))
    ];
  }
  const lengths = new Uint32Array(cells);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      const index = i * width + j;
      lengths[index] = before[i] === after[j]
        ? lengths[index + width + 1]! + 1
        : Math.max(lengths[index + width]!, lengths[index + 1]!);
    }
  }
  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      result.push({ kind: "context", text: before[i++]! });
      j++;
    } else if (i < before.length && (j === after.length || lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) {
      result.push({ kind: "removed", text: before[i++]! });
    } else {
      result.push({ kind: "added", text: after[j++]! });
    }
  }
  return result;
}

export function compareWorkflowUpdate(current: string, shipped: string): { changes: string[]; diff: DiffLine[] } {
  return { changes: summarize(current, shipped), diff: diffLines(current, shipped) };
}
