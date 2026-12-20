import { normalize, scoreQuery } from "../memory/engine.ts";
import { memoryAt, type MemoryRevision, type MemoryScope, type MemoryState } from "./memory-revisions.ts";

type Link = { kind: "requires" | "contradicts" | "supports"; revision: number };
type LocalDate = { local: string; precision: "day" | "minute"; zone: string };

// The worker supplies fresh, validated metadata for this enrollment only.
// Missing entries deny access. Links and aliases are never inferred from text.
export type EvidenceAccess = {
  expiresAt?: number;
  alias?: string;
  links?: readonly Link[];
  correction?: boolean;
  date?: LocalDate;
  dueAt?: number;
};

type Snapshot = {
  state: MemoryState;
  scope: MemoryScope;
  now: number;
  access: ReadonlyMap<number, EvidenceAccess>;
};

const limit = 12;
const historyLifetime = 720 * 3600000;

function authorized({ state, scope, now, access }: Snapshot) {
  // Resolve revisions first so revoking a correction cannot restore the old value.
  const allowed = new Map<number, { row: MemoryRevision; meta: EvidenceAccess }>();
  for (const row of memoryAt(state, scope, now, now)) {
    const meta = access.get(row.revision);
    if (!meta || (meta.expiresAt !== undefined && !(now < meta.expiresAt))) continue;
    // For quotes, from is the original server timestamp, even after late ingestion.
    if (row.assertion.kind === "quote" && now - row.from >= historyLifetime) continue;
    allowed.set(row.revision, { row, meta });
  }
  return allowed;
}

function content({ assertion: a, subject }: MemoryRevision) {
  switch (a.kind) {
    case "quote":
    case "tentative": return subject + " " + a.text;
    case "fact":
    case "preference": return subject + " " + a.attribute + " " + a.value;
    default: return subject;
  }
}

function project(row: MemoryRevision, meta: EvidenceAccess, score: number) {
  const { subject, revision, learnedAt, assertion, from, until } = row;
  const context = ["quote", "tentative", "approval"].includes(assertion.kind);
  return { subject, revision, learnedAt, assertion, from, until, score,
    role: context ? "context" : "current", date: structuredClone(meta.date) };
}

type Query = { question: string; subject?: string; tokens?: number };

export function retrieveEvidence(snapshot: Snapshot, { question, subject, tokens = 2000 }: Query) {
  if (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > 2000) throw new Error("Invalid evidence budget");
  const allowed = authorized(snapshot);
  const excluded = new Set<string>();
  const score = scoreQuery(question);
  const aliases = new Set<string>();
  if (subject === undefined) {
    for (const { row, meta } of allowed.values()) {
      if (meta.alias && normalize(meta.alias) === normalize(question)) aliases.add(row.subject);
    }
    if (aliases.size > 1) excluded.add("ambiguous");
  }

  const scores = new Map<number, number>();
  const subjects = new Set<string>();
  if (!excluded.size) {
    for (const { row } of allowed.values()) {
      const exact = row.subject === subject || aliases.has(row.subject);
      const match = score(content(row), exact);
      if (match) scores.set(row.revision, match);
    }
  }
  let frontier = [...scores.keys()];
  for (let depth = 0; depth <= 2 && frontier.length; depth++) {
    for (const id of frontier) subjects.add(allowed.get(id)!.row.subject);
    for (const { row, meta } of allowed.values()) {
      if (!meta.correction || !subjects.has(row.subject)) continue;
      if (!scores.has(row.revision)) frontier.push(row.revision);
      scores.set(row.revision, 6);
    }
    const next: number[] = [];
    for (const id of frontier) {
      for (const link of allowed.get(id)!.meta.links ?? []) {
        const previous = scores.get(link.revision);
        if (!allowed.has(link.revision) || (depth === 2 && previous === undefined)) {
          excluded.add("missing");
          continue;
        }
        if (previous === undefined) next.push(link.revision);
        const priority = link.kind === "contradicts" ? 5 : 3 - depth;
        scores.set(link.revision, Math.max(priority, previous ?? 0));
      }
    }
    frontier = next;
  }

  if (subject !== undefined && !subjects.has(subject)) excluded.add("missing");
  const evidence: ReturnType<typeof project>[] = [];
  let estimatedTokens = 0;
  for (const [id, score] of [...scores].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
    const { row, meta } = allowed.get(id)!;
    const entry = project(row, meta, score);
    const cost = Math.ceil(Buffer.byteLength(JSON.stringify(entry)) / 4) + 1;
    if (evidence.length === limit || estimatedTokens + cost > tokens) {
      excluded.add("budget");
      break;
    }
    estimatedTokens += cost;
    evidence.push(entry);
  }
  if (!evidence.some(row => row.role === "current")) excluded.add("missing");
  return { evidence, excluded: [...excluded], incomplete: excluded.size > 0, tokens, estimatedTokens };
}

type Cursor = { dueAt: number; revision: number };

function compareDue(a: Cursor, b: Cursor) {
  return a.dueAt - b.dueAt || a.revision - b.revision;
}

// Page over one fixed worker snapshot, independently of any question.
export function scanDue(snapshot: Snapshot, after?: Cursor) {
  const due: Cursor[] = [];
  for (const { row, meta } of authorized(snapshot).values()) {
    if (row.assertion.kind !== "commitment" || row.assertion.status !== "open") continue;
    if (meta.dueAt === undefined || !Number.isSafeInteger(meta.dueAt) || meta.dueAt > snapshot.now) continue;
    const item = { dueAt: meta.dueAt, revision: row.revision };
    if (!after || compareDue(item, after) > 0) due.push(item);
  }
  const page = due.sort(compareDue).slice(0, limit);
  return { ids: page.map(row => row.revision), next: due.length > limit ? page[limit - 1]! : null };
}
