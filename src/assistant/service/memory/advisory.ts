import type { RecordImpact } from "./impact.ts";
import type { FollowUp } from "./follow-up.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { exact, integer, label, requireValid } from "../../../memory/engine.ts";
import type { MemoryAssertion } from "../../memory-revisions.ts";
import type { Lease, Source } from "../lifecycle.ts";
import type { Relation } from "./contract.ts";
import { identity } from "./keys.ts";

type Interval = { from: number; until: number };
type Details = { nextStep?: string; reason?: string };
type Proposal = {
  impact?: RecordImpact;
  ref: string;
  action: "save" | "correct" | "forget";
  subject: string;
  assertion?: MemoryAssertion;
  target?: number;
  links: Relation[];
  due?: Interval;
  followUp?: FollowUp;
  occasion?: { title: string; start: string };
};
export type Citation = Details & {
  subject: string;
  revision: number;
  learnedAt: number;
  originalAt?: number;
  expiresAt?: number;
  assertion: MemoryAssertion;
  links: Relation[];
  due?: Interval;
  followUp?: FollowUp;
};
export type Suggestion = Details & {
  lease: Lease | null;
  request: string;
  subject: string;
  citations: number[];
  change?: Omit<Proposal, "ref" | "subject" | "links" | "occasion" | "impact"> & {
    requestId: string; expectedRevision: number; links?: Relation[];
  };
};
export type Advisory = Details & {
  status: "blocked" | "clarify" | "conflict" | "ready" | "saved" | "forgotten";
  id?: string;
  account?: string;
  subject?: string;
  revision?: number;
  request?: string;
  evidence?: Citation[];
  proposal?: Proposal;
};
export type Resolved = Suggestion & { lease: Lease };
export type Topic = { id: string; revision: number };
type Entry = { input: Resolved; view: Advisory };
type Access = (input: Resolved, id: string, approved: Advisory | undefined, source: Source) => Promise<Advisory>;
const blocked = { status: "blocked" } as const;
const conflict = { status: "conflict" } as const;

export function advisorySession(sources: () => Promise<Source[]>, access: Access, erased?: (scope: Lease["scope"]) => void) {
  const entries = new Map<string, Entry>();
  let question: { request: string; subject: string; view: Advisory; leases: string[] } | undefined;

  async function activeLeases() {
    return (await sources()).filter(row => row.state === "active")
      .map(row => JSON.stringify([identity(row.scope), row.epoch])).sort();
  }

  async function checkQuestion() {
    if (!question) return;
    try {
      if (isDeepStrictEqual(question.leases, await activeLeases())) return;
    } catch { /* An unresolved question cannot survive an uncertain account change. */ }
    question = undefined;
  }

  async function resolve(input: Resolved, id: string, approved?: Advisory) {
    const { scope, epoch } = input.lease;
    const source = (await sources()).find(s => identity(s.scope) === identity(scope));
    if (source?.state !== "active" || source.epoch !== epoch) return blocked;
    return access(input, id, approved, source);
  }

  async function suggest(input: Suggestion): Promise<Advisory> {
    try {
      requireValid(label(input.request) && label(input.subject) &&
        Array.isArray(input.citations) && input.citations.length <= 12 && input.citations.every(n => integer(n) && n > 0) &&
        new Set(input.citations).size === input.citations.length &&
        (input.nextStep === undefined || label(input.nextStep)) && (input.reason === undefined || label(input.reason)) &&
        Object.keys(input).every(k => ["lease","request","subject","citations","nextStep","reason","change"].includes(k)));
      await checkQuestion();
      const matches = question?.request === input.request && question.subject === input.subject;
      if (input.lease === null) {
        exact(input, "lease", "request", "subject", "citations");
        requireValid(!input.citations.length);
        if (question && !matches) return conflict;
        if (question) return question.view;
        const leases = await activeLeases();
        if (!leases.length) return blocked;
        question = { leases, request: input.request, subject: input.subject, view: { status: "clarify", id: randomUUID() } };
        return question.view;
      }
      exact(input.lease, "scope", "epoch");
      requireValid(integer(input.lease.epoch));
      const resolved = { ...input, lease: input.lease };
      const key = JSON.stringify([identity(input.lease.scope), input.subject]);
      if (!input.change && entries.get(key)?.view.proposal) {
        await list();
        if (entries.has(key)) return conflict;
      }
      const view = await resolve(resolved, randomUUID());
      if (view.status === "ready") {
        if (!entries.has(key) && entries.size >= 24) {
          await list();
          if (entries.size >= 24) return blocked;
        }
        if (matches) question = undefined;
        entries.set(key, { input: resolved, view });
      }
      return view;
    } catch { return blocked; }
  }

  async function list() {
    const views: Advisory[] = [];
    for (const [key, { input, view }] of entries) {
      try {
        const fresh = await resolve(input, view.id!);
        if (fresh.status === "ready" && fresh.proposal?.ref === view.proposal?.ref && isDeepStrictEqual(fresh.evidence, view.evidence)) {
          views.push(fresh);
          continue;
        }
      } catch { /* Withdraw the projection on any access failure. */ }
      entries.delete(key);
    }
    await checkQuestion();
    if (question) views.push(question.view);
    return views;
  }

  function afterForget(scope: Lease["scope"]) {
    question = undefined;
    for (const [key, { input }] of entries) {
      if (identity(input.lease.scope) === identity(scope)) entries.delete(key);
    }
    erased?.(scope);
  }
  async function review(ref: string, confirm: () => Promise<boolean>): Promise<Advisory> {
    for (const [key, { input, view }] of entries) {
      if (!view.proposal || view.proposal.ref !== ref) continue;
      entries.delete(key);
      try {
        if (!isDeepStrictEqual(await resolve(input, view.id!), view)) return conflict;
        if (!await confirm()) return blocked;
        const result = await resolve(input, view.id!, view);
        if (result.status === "forgotten") afterForget(input.lease.scope);
        if (result.status === "saved" && !view.proposal.followUp) {
          await suggest({ lease: input.lease, subject: input.subject, request: input.request, citations: [] });
        }
        return result;
      } catch { return blocked; }
    }
    return conflict;
  }
  async function clarify(id: string, lease: Lease, confirm: () => Promise<boolean>): Promise<Advisory> {
    await checkQuestion();
    if (!question || !id || question.view.id !== id) return conflict;
    const { request, subject } = question;
    if (!lease || !await confirm()) return blocked;
    return suggest({ request, subject, lease, citations: [] });
  }
  async function discuss(input: Suggestion, topic: Topic | null, confirm: () => Promise<boolean>) {
    if (topic) {
      const current = (await list()).find(item => item.id === topic.id && item.revision === topic.revision);
      const held = [...entries.values()].find(entry => entry.view.id === topic.id);
      if (!current || !held || input.subject !== held.input.subject || !isDeepStrictEqual(held.input.lease, input.lease)) {
        return conflict;
      }
    }
    if (!await confirm()) return blocked;
    return suggest(input);
  }
  return { suggest, review, list, clarify, discuss, afterForget };
}
