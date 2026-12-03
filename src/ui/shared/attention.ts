/**
 * One colour and one icon per kind of attention. Seven hues cover eight kinds:
 * plans and both reviews share violet because each asks the operator to decide.
 * The CSS lives in styles/attention.css and reads `data-attn` on the element.
 */
export type AttentionKind =
  | "plan"
  | "review"
  | "merge"
  | "reply"
  | "blocked"
  | "degraded"
  | "running"
  | "idle";

export const ATTENTION_ICON: Record<AttentionKind, string> = {
  plan: "plan",
  review: "package",
  merge: "merge",
  reply: "reply",
  blocked: "ban",
  degraded: "clock",
  running: "spinner",
  idle: "pause"
};
