import type { MemoryEvent, MemoryRevision, MemoryScope } from "../../memory-revisions.ts";

export type Enrollment = { scope: MemoryScope; key: Buffer; create?: boolean };
export type Relation = { revision: number; kind: "requires" | "supports" | "contradicts" };
export type Job = { revision: number; dueAt: number };
export type Origin = { resource: "mailbox" | "primary" | "family"; id: string; revision: string };
export type Write = {
  origins?: readonly Origin[];
  op: "write";
  scope: MemoryScope;
  event: MemoryEvent;
  links?: readonly Relation[];
  dueAt?: number;
  expiresAt?: number;
  expectedEpoch?: number;
  cursor?: string;
  progress?: number;
};
export type Command = Write
  | { op: "inspect"; scope: MemoryScope; subject: string; knownAt?: number; effectiveAt?: number }
  | { op: "due"; scope: MemoryScope; after?: Job }
  | { op: "reverse"; scope: MemoryScope; revision: number; after?: number };

export type Position = { revision: number; epoch: number };
export type Checkpoint = Position & { cursor: string | null; progress: number };
export type Item = Pick<MemoryRevision, "revision" | "assertion" | "learnedAt" | "from" | "until" | "subject"> &
  { expiresAt: number | null };
export type Result =
  | { status: "blocked" | "conflict" }
  | ({ status: "ok" } & Position & (
    | { op: "write" }
    | Checkpoint & (
      | { op: "inspect"; items: Item[]; truncated: boolean }
      | { op: "due"; jobs: Job[]; next: Job | null }
      | { op: "reverse"; links: Relation[]; next: number | null }
    )
  ));
