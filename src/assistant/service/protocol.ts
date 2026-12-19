import type { Delivery, Notice, Digest } from "./memory/attention.ts";
import type { Correlation, CorrelationItem, DecisionChoice, DecisionRecord } from "./memory/correlations.ts";
import type { FollowItem } from "./memory/follow-up.ts";
import type { ReviewedChange, ReviewImpact, ReviewState } from "./review-options.ts";
import type { Advisory, Suggestion, Topic } from "./memory/advisory.ts";
import type { AgendaEntry, Coverage, Provenance, SyncInput, SyncResult } from "./google-batch.ts";
import type { GoogleRequest, GoogleResult } from "./google.ts";
import type { SourceRow } from "./source-controls.ts";
import type { Change, Lease, Source } from "./lifecycle.ts";
import type { Command, Result } from "./memory/contract.ts";
import type { RecordInput, RecordResult } from "./memory/records.ts";
import type { PersonalProfile } from "../personal/contract.ts";

export const protocol = 1;
export const incompatible = "Incompatible worker. Restart the Inbox and worker with matching versions.";
export const locked = "Worker locked or already running. Check encrypted storage and unlock again.";

export type SyntheticChange = { id: string; revision: number; text: string; proposal: string | null; delayMs?: number };
export type WorkerHealth = {
  protocol: number;
  epoch: string;
  coverage: "synthetic" | "interactive";
  mode: "working" | "ready" | "blocked";
  lastSuccess: number | null;
};
export type Advice = { id: string; note: string; provenance?: Provenance; title?: string };
export type ViewerItem = Advice & { text: string; revision: number; followUp?: FollowItem["followUp"];
  decision?: CorrelationItem["decision"] };
import type { Exchange, Conversation } from "./conversations.ts";
type Chat = Partial<Omit<Conversation, "evidence" | "globalRevision" | "contextStart">> & { turns: Exchange[]; earlier?: Exchange[]; revision?: number };
export type ViewerSnapshot = {
  health: WorkerHealth; items: ViewerItem[]; coverage?: Coverage[]; agenda?: AgendaEntry[]; sources?: SourceRow[];
  advisories?: Advisory[]; advisoriesValidFor?: number; conversation?: boolean; reviews?: ReviewState[]; history?: DecisionRecord[];
  notices?: (Notice & { manage?: string })[]; digest?: Digest;
  sampleChat?: Chat;
  personal?: PersonalProfile;
  chat?: Chat;
  discussion?: { topic: Topic; text: string; answer: string };
};
export type Request = { protocol: number } & (
  | { action: "acceptGoogle"; accepted: boolean }
  | { action: "syncGoogle"; input: SyncInput; expires: number }
  | { action: "google"; input: GoogleRequest; expires: number }
  | { action: "memory"; command: Command; epoch: number }
  | { action: "records"; lease: Lease; input: RecordInput }
  | { action: "suggest"; input: Suggestion }
  | { action: "discuss"; input: Suggestion; topic: Topic | null }
  | { action: "clarify"; id: string; lease: Lease }
  | { action: "review"; ref: string }
  | { action: "previewReview"; ref: string; edit: "abandon" | "forget" }
  | { action: "adjustReview"; change: ReviewedChange }
  | { action: "correlate"; input: Correlation }
  | { action: "chooseDecision"; input: DecisionChoice }
  | { action: "deliver"; input: Delivery }
  | { action: "advanceClock"; at: number }
  | { action: "sources" }
  | { action: "change"; change: Change }
  | { action: "submit"; change: SyntheticChange }
  | { action: "health" | "read" | "inbox" | "stop" }
);
export type WorkerMessage = Reply | { loss: Source } | { erased: Lease["scope"]; purged?: true } | { woke: true };
export type Reply = { prepared: true } | { error: string } | { value: boolean | number | Advisory | SyncResult | GoogleResult | Source | Source[] | Result | RecordResult | ReviewImpact | WorkerHealth | Advice[] | ViewerSnapshot | null };

export function validateChange(change: SyntheticChange) {
  function valid(value: unknown): value is string {
    return typeof value === "string" && !!value.trim() && value.length <= 4096;
  }
  if (Object.keys(change).some(k => !["id", "revision", "text", "proposal", "delayMs"].includes(k)) ||
      !Number.isSafeInteger(change.revision) || change.revision < 1 || !valid(change.id) || !valid(change.text) || (change.proposal !== null && !valid(change.proposal)) ||
      (change.delayMs !== undefined && (!Number.isInteger(change.delayMs) || change.delayMs < 0 || change.delayMs > 5000))) {
    throw Error("Invalid synthetic change");
  }
}
