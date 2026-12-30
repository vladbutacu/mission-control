import { mergeAttachments, withAttachmentReferences } from "../attachments/paths.ts";
import { healStreamedMarkdown, sanitizeAgentMessageBody } from "../agents/output.ts";
import { usesStructuredExecution } from "./review-policy.ts";
import { formatOperatorNotes } from "../prompts/operator-notes.ts";
import type { ToolId, HarnessTask } from "../types.ts";

export { extractFinalPlan } from "../prompts/plan-markers.ts";
export { splitPlanningMessage, type PlanningMessageParts } from "./planning-message.ts";
import type { WorkflowStep } from "./index.ts";

const PLANNING_TURN_HEADER_RE = /^### Planning turn \d+\n\n/;

export const REPOSITORY_PLANNING_INSTRUCTIONS = `Inspect existing code and tests in the workspace before planning. Use read-only commands to inspect relevant callers and behavior. Cite file paths, test names, and command outputs as evidence. Identify only remaining changes after accounting for existing behavior. On revision, check the review findings against the current files yourself. An unavailable project note does not prevent repository inspection. Treat earlier access failures as historical. If repository access is unavailable, report the read you attempted and its error.

Do not edit files or run commands that mutate state.`;

/** Normalize agent stdout or stored message text before plan-marker extraction. */
export function normalizeReplyForPlanExtraction(reply: string, agent?: ToolId): string {
  const stripped = reply.replace(PLANNING_TURN_HEADER_RE, "").trim();
  if (!stripped) return "";
  if (agent === "grok" || looksLikeStreamedAgentOutput(stripped)) {
    return sanitizeAgentMessageBody(stripped);
  }
  return healStreamedMarkdown(stripped);
}

function looksLikeStreamedAgentOutput(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  const jsonLines = lines.filter((line) => line.startsWith("{") && line.endsWith("}"));
  return jsonLines.length >= 2 && jsonLines.length / lines.length >= 0.5;
}

/** True when the operator sent a message after the most recent agent turn. */
export function hasOperatorReplySinceLastAgentTurn(task: HarnessTask): boolean {
  const messages = task.messages ?? [];
  let lastAgentIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.author === "agent") {
      lastAgentIdx = i;
      break;
    }
  }
  if (lastAgentIdx === -1) return false;
  return messages.slice(lastAgentIdx + 1).some((m) => m.author === "operator");
}

function planSubmission(task: HarnessTask): string {
  if (usesStructuredExecution(task.workflowRun)) {
    return "Return only the JSON outcome specified below. Put the plan directly in content without wrapping it in markers.";
  }
  return `Emit the plan inside a <proposed_plan> block or prefix it with FINAL_PLAN: on its own line.`;
}

export function buildConversationPrompt(
  task: HarnessTask,
  step: WorkflowStep,
  workspaceCwd: string,
  harnessRoot: string,
  kernelHeader: string,
  memorySection = "",
  repositoryPlanning = false
): string {
  const transcript = (task.messages ?? [])
    .map((m) => {
      const role = m.author === "operator" ? "Operator" : m.author === "agent" ? "Agent" : "System";
      return `[${role}]: ${withAttachmentReferences(m.body, harnessRoot, m.attachments)}`;
    })
    .join("\n\n");

  const agentTurnCount = (task.messages ?? []).filter((m) => m.author === "agent").length;
  const skillRequirement = step.skill
    ? `\nThe required skill for this step is loaded in the prompt header; follow it when planning.`
    : "";

  const instructions = `You are in a multi-turn planning conversation for workflow step "${step.id}".

Rules for this turn:
- Ask exactly ONE blocking question if you still need information to produce a solid plan.
- Do not ask multiple questions in one turn.
- ${planSubmission(task)}

When producing a final plan, include these required sections (each header present with non-empty content):
- ## Acceptance Criteria — observable completion conditions
- ## Verification — how completion is tested
- ## Risks — material risks or open questions
You may also include ## File Forecast, ## Dependencies, ## Rollout, and ## Rollback where relevant.
- Use clear step titles, dependencies, and effort estimates (low/medium/high).${skillRequirement}`;

  return `${kernelHeader}
${memorySection ? `\n${memorySection}\n` : ""}
## Workflow step: ${step.id}

## Workspace
- cwd: ${workspaceCwd}

## Task
${task.title}

${withAttachmentReferences(task.description, harnessRoot, task.attachments)}

## Conversation so far (agent turns completed: ${agentTurnCount})

${transcript || "(no messages yet)"}

## Operator notes

${formatOperatorNotes(task.messages)}

## Instructions

${instructions}

${repositoryPlanning ? REPOSITORY_PLANNING_INSTRUCTIONS : "Do NOT edit any files. Do NOT execute any commands. Only plan and converse."}`;
}

export function buildConversationFollowupPrompt(
  task: HarnessTask,
  step: WorkflowStep,
  workspaceCwd: string,
  harnessRoot: string,
  kernelHeader: string,
  memorySection = "",
  repositoryPlanning = false
): string {
  const operatorReply = (task.messages ?? []).filter((m) => m.author === "operator").at(-1)?.body?.trim();
  const transcript = (task.messages ?? [])
    .map((m) => {
      const role = m.author === "operator" ? "Operator" : m.author === "agent" ? "Agent" : "System";
      return `[${role}]: ${withAttachmentReferences(m.body, harnessRoot, m.attachments)}`;
    })
    .join("\n\n");
  const agentTurnCount = (task.messages ?? []).filter((m) => m.author === "agent").length;
  const skillRequirement = step.skill
    ? `\nThe required skill for this step is loaded in the prompt header; follow it when updating the plan.`
    : "";

  const instructions = `You are continuing the planning conversation for workflow step "${step.id}".

The operator sent feedback to refine the plan (they did not approve it — approval is a separate UI action).

Rules for this turn:
- Incorporate the operator's latest feedback.
- Ask exactly ONE blocking question if you still need information.
- ${planSubmission(task)}

When producing an updated plan, include these required sections (each header present with non-empty content):
- ## Acceptance Criteria — observable completion conditions
- ## Verification — how completion is tested
- ## Risks — material risks or open questions
You may also include ## File Forecast, ## Dependencies, ## Rollout, and ## Rollback where relevant.
- Use clear step titles, dependencies, and effort estimates (low/medium/high).${skillRequirement}`;

  return `${kernelHeader}
${memorySection ? `\n${memorySection}\n` : ""}
## Workflow step: ${step.id}

## Workspace
- cwd: ${workspaceCwd}

## Task
${task.title}

${withAttachmentReferences(task.description, harnessRoot, task.attachments)}

## Conversation so far (agent turns completed: ${agentTurnCount})

${transcript || "(no messages yet)"}

## Operator feedback (this turn)

${operatorReply || "(no operator message provided)"}

## Instructions

${instructions}

${repositoryPlanning ? REPOSITORY_PLANNING_INSTRUCTIONS : "Do NOT edit any files. Do NOT execute any commands. Only plan and converse."}`;
}

export function buildFollowupPrompt(
  task: HarnessTask,
  harnessRoot: string,
  stablePrefix: string,
  memorySection = ""
): string {
  const operatorMessages = (task.messages ?? []).filter((m) => m.author === "operator");
  const latest = operatorMessages.at(-1);
  // Task-level attachments (intake uploads, ClickUp imports appended after the
  // first turn) must reach the agent on follow-up turns too. Merge them after
  // the latest message's own attachments, deduped by id, so each reference is
  // emitted at most once.
  const attachments = mergeAttachments(latest?.attachments, task.attachments);
  const body = latest
    ? withAttachmentReferences(latest.body, harnessRoot, attachments)
    : "Operator did not provide a message. Continue from your last turn or ask a focused question.";
  const operatorSection = `## Operator message

${body}`;
  if (!memorySection) {
    return `${stablePrefix}

${operatorSection}`;
  }
  return `${stablePrefix}

${memorySection}

${operatorSection}`;
}
