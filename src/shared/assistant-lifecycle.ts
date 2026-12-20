import type { RuleDraft } from "./assistant-automation.ts";

export type RuleOperation = "pause" | "resume" | "retire" | "restore" | "undo" | "recover" | "reschedule" | "next";
export type RuleChange =
  | { operation: Exclude<RuleOperation, "reschedule" | "next"> }
  | { operation: "reschedule" | "next"; time: string };

export type RuleState = "active" | "paused" | "retired" | "attention" | "revoked";
export interface RuleReference {
  id: string;
  revision: number;
  snapshot: string;
}

export interface ManagedRule extends RuleReference {
  title: string;
  state: RuleState;
  trigger: RuleDraft["trigger"];
  nextRun: number | null;
  expiresAt: number;
  lastChange: string;
  reason: string;
  permissions: string;
  history: { at: number; revision: number; label: string }[];
  allowed: RuleOperation[];
}

export interface RuleQuote {
  reference: RuleReference;
  change: RuleChange;
  preparedAt: number;
  summary: string;
  nextRun: number | null;
}

export type LifecycleResult =
  | { kind: "inventory" | "explain"; item: ManagedRule | null }
  | { kind: "clarify"; question: string }
  | { kind: "proposal"; confirmationId: string; quote: RuleQuote }
  | { kind: "changed"; confirmationId: string; item: ManagedRule }
  | { kind: "cancelled"; confirmationId: string };

export type LifecycleInput =
  | { operation: "ask"; message: string; reference?: RuleReference }
  | { operation: "preview"; reference: RuleReference; change: RuleChange }
  | { operation: "confirm" | "cancel"; confirmationId: string; quote: RuleQuote };

export type LifecycleRequest = { version: 1; sessionId: string } & LifecycleInput;
