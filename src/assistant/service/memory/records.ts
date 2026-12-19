import { exact, integer, label, requireValid } from "../../../memory/engine.ts";
import type { MemoryAssertion } from "../../memory-revisions.ts";
import type { Lease } from "../lifecycle.ts";
import type { Citation, Resolved } from "./advisory.ts";
import type { Relation } from "./contract.ts";
import { decide } from "./decisions.ts";
import type { FollowUp, ReviewContext } from "./follow-up.ts";
import { clearHistory } from "./forget.ts";
import { impact, readable, totals, type RecordImpact } from "./impact.ts";
import { fingerprint, identity } from "./keys.ts";
import { authorized, currentOrigin } from "./read.ts";

export type { RecordImpact };
export type RecordEdit = { action: "correct"; target: number; value: string } |
  { action: "stop" | "forget"; target: number } | { action: "clear" };
export type PageInput = { op: "list"; before?: number; revision?: number; subject?: string; target?: number };
export type EditInput = { op: "preview" | "confirm"; revision: number; requestId: string; edit: RecordEdit; approval?: string };
export type RecordInput = PageInput | EditInput;
export type RecordItem = {
  revision: number; subject: string; assertion: MemoryAssertion; learnedAt: number; from: number; expiresAt?: number;
  saved: boolean; corrected: boolean; reason?: string; nextStep?: string; due?: { from: number; until: number };
  followUp?: FollowUp["kind"]; links: (Relation & { subject: string })[]; linkCount: number; origins: string[];
};
type Snapshot = { account: string; revision: number; validFor?: number };
export type RecordPage = Snapshot & { kind: "page"; rows: RecordItem[]; next?: number; history: number; saved: number };
export type RecordPreview = Snapshot & { kind: "preview"; action: RecordEdit["action"]; target?: RecordItem;
  value?: string; impact: RecordImpact; approval: string };
export type RecordReceipt = { kind: "receipt"; action: RecordEdit["action"]; revision: number };
export type RecordResult = RecordPage | RecordPreview | RecordReceipt | { kind: "conflict" | "blocked" };
const conflict = { kind: "conflict" } as const;
const blocked = { kind: "blocked" } as const;

function validate(ctx: ReviewContext, lease: Lease, input: RecordInput) {
  exact(lease, "scope", "epoch");
  requireValid(ctx.source?.state === "active" && ctx.scope !== undefined && identity(ctx.scope) === identity(lease.scope) &&
    identity(ctx.source.scope) === identity(lease.scope) && integer(lease.epoch) && ctx.source.epoch === lease.epoch);
  if (input.op === "list") {
    const fields = (["before", "revision", "subject", "target"] as const).filter(k => Object.hasOwn(input, k));
    exact(input, "op", ...fields);
    for (const k of fields) {
      if (k === "subject") requireValid(label(input.subject!));
      else requireValid(integer(input[k]!) && (k === "revision" || input[k]! > 0));
    }
    requireValid(input.before === undefined || input.revision !== undefined);
    return;
  }
  exact(input, "op", "revision", "requestId", "edit", ...(input.op === "confirm" ? ["approval"] : []));
  requireValid((input.op === "preview" || (input.op === "confirm" && label(input.approval!))) &&
    integer(input.revision) && label(input.requestId));
  const { edit } = input;
  if (edit.action === "clear") return exact(edit, "action");
  exact(edit, "action", "target", ...(edit.action === "correct" ? ["value"] : []));
  requireValid(integer(edit.target) && edit.target > 0 && (edit.action === "forget" || edit.action === "stop" ||
    (edit.action === "correct" && label(edit.value) && edit.value === edit.value.trim())));
}

type Stored = Pick<RecordItem, "revision" | "subject" | "learnedAt" | "from"> & {
  assertion: string; expiresAt: number | null; metadata: string | null; corrected: number;
};

async function load(ctx: ReviewContext, input: PageInput): Promise<RecordItem[]> {
  const { tx, now } = ctx;
  const rows = await tx.all<Stored>(`SELECT e.revision,e.subject,e.learnedAt,e.starts AS "from",e.assertion,
    e.expiresAt,r.metadata, EXISTS(SELECT 1 FROM evidence prior WHERE prior.field=e.field
      AND prior.subject!='' AND prior.revision<e.revision) AS corrected
    FROM evidence e LEFT JOIN reviewed r USING(revision)
    WHERE (?4 IS NULL OR e.revision<?4) AND (?5 IS NULL OR e.revision=?5) AND (?6 IS NULL OR e.subject=?6)
      AND ${readable} ORDER BY e.revision DESC LIMIT 13`,
  [now, now, now, input.before ?? null, input.target ?? null, input.subject ?? null]);
  const result: RecordItem[] = [];
  for (const { metadata, corrected, assertion, expiresAt, ...row } of rows) {
    const { reason, nextStep, due, followUp } = JSON.parse(metadata ?? "{}") as Citation;
    const links = await tx.all<RecordItem["links"][number]>(`SELECT e.subject,e.revision,kind FROM edges
      JOIN evidence e ON e.revision=target WHERE source=?4 AND ${authorized("e")} ORDER BY target DESC`,
    [now, now, now, row.revision]);
    const origins = await tx.all<{ resource: string }>(`SELECT DISTINCT resource FROM origin_history h WHERE token IN (
      SELECT token FROM origin_links WHERE revision=?1 UNION SELECT token FROM review_origins WHERE revision=?1)
      AND ${currentOrigin("?2")} ORDER BY resource`,
    [row.revision, now]);
    result.push({ ...row, assertion: JSON.parse(assertion), corrected: !!corrected, saved: metadata !== null,
      links: links.slice(0, 3), linkCount: links.length, origins: origins.map(o => o.resource),
      ...(expiresAt !== null && { expiresAt }), ...(reason && { reason }), ...(nextStep && { nextStep }),
      ...(due && { due }), ...(followUp && { followUp: followUp.kind }) });
  }
  return result;
}

async function boundary(ctx: ReviewContext) {
  const [row] = await ctx.tx.all<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
    SELECT MIN(starts) AS at FROM evidence WHERE starts>?1
    UNION ALL SELECT MIN(ends) FROM evidence WHERE ends>?1
    UNION ALL SELECT MIN(expiresAt) FROM evidence WHERE expiresAt>?1
    UNION ALL SELECT MIN(covered) FROM origin_history WHERE active=1 AND covered>?1
    UNION ALL SELECT MIN(validUntil) FROM origin_history WHERE active=1 AND validUntil>?1
    UNION ALL SELECT MIN(expires) FROM origin_history WHERE active=1 AND expires>?1)`, [ctx.now]);
  if (row!.at !== null) ctx.validUntil = Math.min(row!.at, ctx.validUntil ?? Infinity);
  return row!.at;
}

function proposal(lease: Lease, input: EditInput, target: RecordItem): Resolved | undefined {
  const { edit, requestId, revision: expectedRevision } = input;
  const { assertion, subject, revision } = target;
  if (edit.action === "clear") return;
  const base = { requestId, expectedRevision, target: revision };
  const common = { lease, request: subject, subject, citations: [] };
  if (edit.action === "forget") return { ...common, change: { ...base, action: "forget" } };
  const change = { ...base, action: "correct" } as const;
  if (edit.action === "stop" && assertion.kind === "commitment" && assertion.status === "open") {
    return { ...common, change: { ...change, assertion: { ...assertion, status: "abandoned" } } };
  }
  if (edit.action === "correct" && (assertion.kind === "fact" || assertion.kind === "preference") &&
      assertion.value.trim() !== edit.value) {
    return { ...common, change: { ...change, assertion: { ...assertion, value: edit.value } } };
  }
}

export async function records(ctx: ReviewContext, lease: Lease, input: RecordInput): Promise<RecordResult> {
  try { validate(ctx, lease, input); } catch { return blocked; }
  const { tx, key, current, now } = ctx;
  if (input.revision !== undefined && input.revision !== current.revision) return conflict;
  const until = await boundary(ctx);
  const snapshot = { account: lease.scope.account, revision: current.revision };
  const lifetime = until === null ? {} : { validFor: until - now };
  if (input.op === "list") {
    const rows = await load(ctx, input);
    return { kind: "page", ...snapshot, ...lifetime, ...await totals(tx, now), rows: rows.slice(0, 12),
      ...(rows.length > 12 && { next: rows[11]!.revision }) };
  }
  const { edit, requestId } = input;
  if ((await tx.all("SELECT 1 FROM receipts WHERE request=?", [fingerprint(key, "request", requestId)])).length) return conflict;
  const target = edit.action === "clear" ? undefined : (await load(ctx, { op: "list", target: edit.target }))[0];
  const change = target && proposal(lease, input, target);
  if (!change && edit.action !== "clear") return conflict;
  const decision = change && await decide(tx, key, current, now, change, requestId, undefined, ctx, "record");
  if (change && decision?.status !== "ready") return conflict;
  const affected = await impact(tx, key, now, edit);
  if (!affected.selection || (edit.action === "clear" && !affected.result.history)) return conflict;
  const view = { ...snapshot, action: edit.action, ...(target && { target }), impact: affected.result,
    ...(edit.action === "correct" && { value: edit.value }) };
  const approval = fingerprint(key, "record-review", JSON.stringify([identity(lease.scope), lease.epoch, current.epoch,
    requestId, view, affected.digest, until, decision]));
  if (input.op === "preview") return { kind: "preview", ...view, ...lifetime, approval };
  if (input.approval !== approval) return conflict;
  if (edit.action === "clear") {
    const revision = await clearHistory(ctx, requestId, affected.selection);
    return { kind: "receipt", action: edit.action, revision };
  }
  const result = await decide(tx, key, current, now, change!, requestId, decision, ctx, "record");
  if (!result.revision || (result.status !== "saved" && result.status !== "forgotten")) return conflict;
  if (edit.action === "stop" && (await tx.all("SELECT 1 FROM sqlite_schema WHERE name='follow_ups'")).length) {
    await tx.run("DELETE FROM follow_ups WHERE revision=?", [edit.target]);
  }
  return { kind: "receipt", action: edit.action, revision: result.revision };
}
