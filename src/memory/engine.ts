import { isDeepStrictEqual } from "node:util";

export type RevisionEvent<S, A> = {
  requestId: string;
  expectedRevision: number;
  scope: S;
  subject: string;
  from: number;
  until: number | null;
  assertion: A;
};

export type Revision<S, A> = RevisionEvent<S, A> & { revision: number; learnedAt: number };

export function requireValid(condition: boolean) {
  if (!condition) throw new Error("Invalid memory revision");
}

export function exact(value: object, ...fields: string[]) {
  requireValid(Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)));
}

export function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function label(value: string) {
  return nonBlank(value) && value.length <= 1024;
}

export function integer(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

export type RevisionState<S, A> = {
  schema: 1;
  scope: S;
  revisions: readonly Revision<S, A>[];
  noOps: readonly { event: RevisionEvent<S, A>; receivedAt: number }[];
};

interface DomainPolicy<S, A, H> {
  validateScope(scope: S): void;
  validateAssertion(assertion: A, now: number): void;
  key(event: RevisionEvent<S, A>): string;
  history(): H;
  observe(history: H, event: RevisionEvent<S, A>): boolean;
}

export function revisionEngine<S, A, H>(policy: DomainPolicy<S, A, H>) {
  type MemoryScope = S;
  type MemoryEvent = RevisionEvent<S, A>;
  type MemoryRevision = Revision<S, A>;
  type MemoryState = RevisionState<S, A>;
  const { validateScope, validateAssertion, observe } = policy;

  function createMemory(scope: MemoryScope): MemoryState {
    validateScope(scope);
    return { schema: 1, scope: structuredClone(scope), revisions: [], noOps: [] };
  }

  function checkState(state: MemoryState, scope: MemoryScope) {
    validateScope(scope);
    exact(state, "schema", "scope", "revisions", "noOps");
    requireValid(state.schema === 1 && isDeepStrictEqual(state.scope, scope) &&
      Array.isArray(state.revisions) && Array.isArray(state.noOps));
    const ids = new Set<string>();
    const historyIndex = policy.history();
    let lastTime = 0;
    let receiptIndex = 0;
    function checkEvent(event: MemoryEvent, time: number, noOp: boolean) {
      requireValid(time >= lastTime && !ids.has(event.requestId));
      lastTime = time;
      ids.add(event.requestId);
      validateEvent(event, scope, time);
      requireValid(observe(historyIndex, event) === noOp);
    }
    for (const [index, row] of state.revisions.entries()) {
      const { revision, learnedAt, ...event } = row;
      requireValid(revision === index + 1 && event.expectedRevision === index);
      checkEvent(event, learnedAt, false);
      // A receipt belongs after the revision it observed and before the next write.
      while (state.noOps[receiptIndex]?.event.expectedRevision === revision) {
        const receipt = state.noOps[receiptIndex++]!;
        exact(receipt, "event", "receivedAt");
        checkEvent(receipt.event, receipt.receivedAt, true);
      }
    }
    requireValid(receiptIndex === state.noOps.length);
    return historyIndex;
  }

  function validateEvent(event: MemoryEvent, scope: MemoryScope, now: number) {
    exact(event, "requestId", "expectedRevision", "scope", "subject", "from", "until", "assertion");
    requireValid(isDeepStrictEqual(scope, event.scope) && label(event.requestId) && label(event.subject));
    requireValid(integer(now) && integer(event.expectedRevision) &&
      integer(event.from) && (event.until === null || (integer(event.until) && event.until > event.from)));
    validateAssertion(event.assertion, now);
  }

  function reviseMemory(
    state: MemoryState, scope: MemoryScope, event: MemoryEvent, now: number,
  ): MemoryState {
    const historyIndex = checkState(state, scope);
    validateEvent(event, scope, now);
    const history = state.revisions;
    requireValid(now >= (history.at(-1)?.learnedAt ?? 0) && now >= (state.noOps.at(-1)?.receivedAt ?? 0));
    const receipt = state.noOps.find(row => row.event.requestId === event.requestId);
    if (receipt) {
      requireValid(isDeepStrictEqual(receipt.event, event));
      return state;
    }
    const retry = history.find(row => row.requestId === event.requestId);
    if (retry) {
      requireValid(isDeepStrictEqual(retry, { ...event, revision: retry.revision, learnedAt: retry.learnedAt }));
      return state;
    }
    requireValid(event.expectedRevision === history.length);
    if (observe(historyIndex, event)) {
      return { ...state, noOps: [...state.noOps, { event: structuredClone(event), receivedAt: now }] };
    }
    const revision = { ...structuredClone(event), revision: history.length + 1, learnedAt: now };
    return { ...state, revisions: [...history, revision] };
  }

  function memoryAt(
    state: MemoryState, scope: MemoryScope, knownAt: number, effectiveAt: number,
  ): MemoryRevision[] {
    checkState(state, scope);
    requireValid(integer(knownAt) && integer(effectiveAt));
    const selected = new Map<string, MemoryRevision>();
    for (const row of state.revisions) {
      if (row.learnedAt > knownAt || row.from > effectiveAt || (row.until !== null && effectiveAt >= row.until)) continue;
      const key = policy.key(row);
      selected.delete(key);
      selected.set(key, row);
    }
    return structuredClone([...selected.values()]);
  }

  function revisionAt(state: MemoryState, scope: S, revision: number, now: number) {
    checkState(state, scope);
    requireValid(integer(revision) && revision > 0 && integer(now));
    const row = state.revisions[revision - 1];
    return row && row.learnedAt <= now ? structuredClone(row) : undefined;
  }

  return { createMemory, reviseMemory, memoryAt, revisionAt };
}

export function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().trim();
}

function words(text: string) {
  return normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function scoreQuery(question: string) {
  const terms = new Set(words(question));
  return (content: string, exactMatch: boolean) => {
    if (exactMatch) return 4;
    const hits = [...new Set(words(content))].filter(word => terms.has(word)).length;
    return hits ? hits / terms.size : 0;
  };
}
