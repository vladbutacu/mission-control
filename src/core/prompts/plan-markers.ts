import { healStreamedMarkdown } from "../agents/output.ts";
import { editOutsideJson, maskJsonBlocks } from "../agents/output-utils.ts";

const PROPOSED_PLAN_BLOCK_RE = /<proposed_plan>\s*([\s\S]*?)<\/proposed_plan>/di;
const FINAL_PLAN_MARKER_RE = /(?:^|\n)FINAL_PLAN:\s*([\s\S]+)/di;
const HAS_PROPOSED_PLAN_RE = /<proposed_plan/i;
const HAS_FINAL_PLAN_RE = /^FINAL_PLAN:/im;

/** True when text contains a proposed_plan block or FINAL_PLAN marker. */
export function hasPlanMarker(text: string): boolean {
  const prose = maskJsonBlocks(text);
  return HAS_PROPOSED_PLAN_RE.test(prose) || HAS_FINAL_PLAN_RE.test(prose);
}

function stripOuterMarkdownFence(text: string): string {
  const fence = text.match(/^(`{3,})(?:markdown|md)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n\1[^\S\r\n]*$/i);
  return (fence?.[2] ?? text).trim();
}

/**
 * Plan text without its transport wrapper: an outer markdown fence and a
 * <proposed_plan> block. Text that has neither comes back trimmed.
 */
export function unwrapPlanContent(content: string): string {
  const unfenced = stripOuterMarkdownFence(content.trim());
  const block = PROPOSED_PLAN_BLOCK_RE.exec(maskJsonBlocks(unfenced))?.indices?.[1];
  return block ? unfenced.slice(...block).trim() :
    editOutsideJson(unfenced, prose => prose.replace(/<\/?proposed_plan>/gi, "")).trim();
}

interface PlanExtraction {
  plan: string;
  matchIndex: number;
}

/** Locate plan body and its start index inside already-normalized text. */
function findPlanExtraction(normalized: string): PlanExtraction | null {
  const prose = maskJsonBlocks(normalized);
  const block = PROPOSED_PLAN_BLOCK_RE.exec(prose);
  const blockRange = block?.indices?.[1];
  if (block && blockRange && block[1]?.trim()) {
    return { plan: normalized.slice(...blockRange).trim(), matchIndex: block.index };
  }
  const marker = FINAL_PLAN_MARKER_RE.exec(prose);
  const markerRange = marker?.indices?.[1];
  if (marker && markerRange && marker[1]?.trim()) {
    return { plan: stripOuterMarkdownFence(normalized.slice(...markerRange).trim()), matchIndex: marker.index };
  }
  return null;
}

/** Extract plan markdown from normalized agent reply text. */
export function extractPlanBody(normalized: string): string | undefined {
  return findPlanExtraction(normalized)?.plan;
}

export interface PlanContentParts {
  preamble: string;
  plan: string;
}

/** Split narrative content from an embedded plan marker block. */
export function splitPlanContent(content: string): PlanContentParts | null {
  const extraction = findPlanExtraction(content);
  if (!extraction) return null;
  return {
    preamble: content.slice(0, extraction.matchIndex).trim(),
    plan: extraction.plan
  };
}

/** Extract the final plan from a raw agent reply (applies stream markdown healing). */
export function extractFinalPlan(reply: string): string | undefined {
  return extractPlanBody(healStreamedMarkdown(reply));
}
