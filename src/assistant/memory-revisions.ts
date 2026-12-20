import {
  exact, integer, label, requireValid, revisionEngine, type Revision, type RevisionEvent, type RevisionState,
} from "../memory/engine.ts";

export type MemoryScope = { owner: string; account: string; generation: number };
type CalendarObservation = {
  kind: "calendar";
  occurrence: string;
  version: string;
  order: number;
  observedAt: number;
  status: "present" | "cancelled";
};

// Only explicit user assertions enter the intent variants. Approval records are historical data.
export type MemoryAssertion =
  | { kind: "quote" | "tentative"; speaker: string; text: string }
  | { kind: "fact" | "preference"; attribute: string; value: string }
  | { kind: "commitment"; owner: "user"; status: "open" | "complete" | "abandoned" }
  | { kind: "approval"; proposal: string; decision: "accepted" | "rejected" }
  | { kind: "attendance"; occurrence: string; attending: boolean }
  | CalendarObservation;

export type MemoryEvent = RevisionEvent<MemoryScope, MemoryAssertion>;
export type MemoryRevision = Revision<MemoryScope, MemoryAssertion>;
export type MemoryState = RevisionState<MemoryScope, MemoryAssertion>;

function validateAssertion(a: MemoryAssertion, now: number) {
  switch (a.kind) {
    case "quote":
    case "tentative":
      exact(a, "kind", "speaker", "text");
      return requireValid(label(a.speaker) && label(a.text));
    case "fact":
    case "preference":
      exact(a, "kind", "attribute", "value");
      return requireValid(label(a.attribute) && label(a.value));
    case "commitment":
      exact(a, "kind", "owner", "status");
      return requireValid(a.owner === "user" && ["open", "complete", "abandoned"].includes(a.status));
    case "approval":
      exact(a, "kind", "proposal", "decision");
      return requireValid(label(a.proposal) && ["accepted", "rejected"].includes(a.decision));
    case "attendance":
      exact(a, "kind", "occurrence", "attending");
      return requireValid(label(a.occurrence) && typeof a.attending === "boolean");
    case "calendar":
      exact(a, "kind", "occurrence", "version", "order", "observedAt", "status");
      return requireValid(label(a.occurrence) && label(a.version) && integer(a.order) &&
        integer(a.observedAt) && a.observedAt <= now && ["present", "cancelled"].includes(a.status));
    default:
      throw new Error("Unsupported memory assertion");
  }
}

function validateScope(scope: MemoryScope) {
  exact(scope, "owner", "account", "generation");
  requireValid(label(scope.owner) && label(scope.account) && integer(scope.generation));
}

function field({ assertion: a, subject, requestId }: MemoryEvent) {
  switch (a.kind) {
    case "quote":
    case "tentative": return requestId;
    case "fact":
    case "preference": return a.attribute;
    case "calendar":
    case "attendance": return a.occurrence;
    case "approval": return a.proposal;
    case "commitment": return subject;
  }
}

type CalendarHistory = {
  latest: number;
  versions: Map<string, MemoryEvent>;
  orders: Set<number>;
};

function observe(calendar: Map<string, CalendarHistory>, event: MemoryEvent) {
  const incoming = event.assertion;
  if (incoming.kind !== "calendar") return false;
  const key = JSON.stringify([event.subject, incoming.occurrence]);
  const history = calendar.get(key) ?? { latest: -1, versions: new Map<string, MemoryEvent>(), orders: new Set<number>() };
  const prior = history.versions.get(incoming.version);
  if (prior) {
    requireValid(prior.assertion.kind === "calendar" && incoming.order === prior.assertion.order &&
      incoming.status === prior.assertion.status && event.from === prior.from && event.until === prior.until);
    return true;
  }
  requireValid(!history.orders.has(incoming.order));
  if (incoming.order < history.latest) return true;
  history.latest = incoming.order;
  history.versions.set(incoming.version, event);
  history.orders.add(incoming.order);
  calendar.set(key, history);
  return false;
}

export function memoryKey(row: MemoryEvent) {
  return JSON.stringify([row.subject, row.assertion.kind, field(row)]);
}

export const { createMemory, reviseMemory, memoryAt } = revisionEngine({
  validateScope,
  validateAssertion,
  key: memoryKey,
  history: () => new Map<string, CalendarHistory>(),
  observe,
});
