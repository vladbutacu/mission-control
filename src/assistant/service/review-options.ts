import type { RecordImpact } from "./memory/impact.ts";

export type CadenceAction = "enable" | "daily" | "twice" | "pause" | "resume" | "remove";
export type DecisionAction = "handled" | "dismiss" | "snooze" | "abandon" | "forget";
export type ReviewChange = { ref: string; action: CadenceAction | DecisionAction | "stopReminder" };
export type ReviewImpact = { impact: RecordImpact; approval: string };
export type ReviewedChange = ReviewChange & { approval?: string };
export type ReviewState = {
  ref: string; account: string; state: "off" | "active" | "paused"; minutes: number;
  nextAt: number | null; lastAt: number | null; examined: number; waiting: boolean; expiresAt: number | null;
};

export const decisionActions: DecisionAction[] = ["handled", "snooze", "dismiss", "abandon", "forget"];

export function optionsFor(row: ReviewState): CadenceAction[] {
  if (row.state === "off") return ["enable"];
  if (row.state === "paused") return ["resume", "remove"];
  return [row.minutes === 1440 ? "twice" : "daily", "pause", "remove"];
}
