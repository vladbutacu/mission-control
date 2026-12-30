import { sanitizeAgentMessageBody } from "../agents/output.ts";
import { structuredReply } from "../agents/output-utils.ts";
import { splitPlanContent, unwrapPlanContent } from "../prompts/plan-markers.ts";

/** Display a complete planner response without changing the saved transcript or run events. */
export function planningOutcomeDisplay(body: string): { text: string; plan: boolean } | undefined {
  const json = structuredReply(body);
  if (!json) return;
  const { outcome, content, text } = JSON.parse(json);
  if (outcome === "plan" && typeof content === "string" && content.trim()) {
    return { text: unwrapPlanContent(content), plan: true };
  }
  if (["question", "failure", "interrupted"].includes(outcome) && typeof text === "string" && text.trim()) {
    return { text: text.trim(), plan: false };
  }
}

export interface PlanningMessageParts {
  turnLabel?: string;
  preamble: string;
  plan: string;
}

/** Split a planning-thread message into narrative and proposed-plan sections for UI rendering. */
export function splitPlanningMessage(body: string): PlanningMessageParts | null {
  const sanitized = sanitizeAgentMessageBody(body);
  const turnMatch = sanitized.match(/^(### Planning turn \d+)\n\n/);
  const turnLabel = turnMatch?.[1];
  const content = turnMatch ? sanitized.slice(turnMatch[0].length) : sanitized;

  const parts = splitPlanContent(content);
  if (!parts) return null;
  return { ...(turnLabel !== undefined ? { turnLabel } : {}), preamble: parts.preamble, plan: parts.plan };
}
