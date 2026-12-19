import { impact } from "./impact.ts";
import { queueReminder } from "./attention.ts";
import { promiseKey } from "./origins.ts";
import { bindPromise } from "./source-copies.ts";
import { planReview } from "./review-plan.ts";
import { type ReviewContext } from "./follow-up.ts";
import { isDeepStrictEqual } from "node:util";
import type { Transaction } from "../../../core/storage/transactions.ts";
import { exact, integer, label, requireValid } from "../../../memory/engine.ts";
import { createMemory, memoryKey, reviseMemory } from "../../memory-revisions.ts";
import type { Advisory, Citation, Resolved } from "./advisory.ts";
import type { Checkpoint, Write } from "./contract.ts";
import { erase, forget } from "./forget.ts";
import { fingerprint } from "./keys.ts";
import { fitsAfterApproval, projectEvidence } from "./projection.ts";
import { dependencies } from "./relations.ts";
import { write } from "./write.ts";

const conflict = { status: "conflict" } as const;
function confirmed(row: Citation) {
  return row.assertion.kind === "fact" || row.assertion.kind === "preference" ||
    (row.assertion.kind === "commitment" && row.assertion.status === "open");
}

export async function decide(tx: Transaction, key: Buffer, current: Checkpoint, now: number,
  input: Resolved, id: string, approved: Advisory | undefined, context?: ReviewContext,
  selection: "subject" | "record" = "subject"): Promise<Advisory> {
  const { subject, request, lease: { scope }, citations, change, nextStep, reason } = input;
  if (selection === "record") requireValid(change?.target !== undefined && !citations.length && change.action !== "save");
  const { evidence, incomplete } = await projectEvidence(tx, input, now, selection);
  const target = evidence.find(row => row.revision === change?.target);
  const cited = evidence.filter(row => citations.includes(row.revision));
  if (cited.length !== citations.length || incomplete) return conflict;
  const sources = cited.filter(row => row !== target);
  const required = new Set(sources.map(row => row.revision));
  for (const revision of required) {
    const row = evidence.find(entry => entry.revision === revision)!;
    requireValid(confirmed(row));
    for (const link of row.links) required.add(link.revision);
  }
  const saved = evidence.find(row => row.subject === subject && confirmed(row) && row.nextStep);
  const view: Advisory = { status: "ready", id, account: scope.account, subject, revision: current.revision, request, evidence };
  if (nextStep || reason) {
    requireValid(change !== undefined || (cited.length > 0 && cited.every(confirmed)));
    if (nextStep) view.nextStep = nextStep;
    if (reason) view.reason = reason;
  } else if (saved?.nextStep && !change) {
    view.nextStep = saved.nextStep;
    if (saved.reason) view.reason = saved.reason;
  }
  if (!change) return view;
  const { action, requestId, expectedRevision, assertion, due, followUp } = change;
  requireValid(Object.keys(change).every(k =>
    ["action","requestId","expectedRevision","target","assertion","links","due","followUp"].includes(k)) &&
    ["save","correct","forget"].includes(action) && label(requestId) && integer(expectedRevision));
  if (expectedRevision !== current.revision ||
    (action === "save" ? change.target !== undefined : target?.subject !== subject)) return conflict;
  if (action === "forget") {
    requireValid(assertion === undefined && due === undefined && change.links === undefined && !nextStep && !reason &&
      sources.length === 0 && ["fact","preference","commitment","tentative","quote"].includes(target!.assertion.kind));
  } else {
    requireValid(assertion !== undefined && ["fact","preference","commitment"].includes(assertion.kind));
  }
  if (due !== undefined) {
    exact(due, "from", "until");
    requireValid(integer(due.from) && integer(due.until) && due.until > due.from && Number.isFinite(new Date(due.until).getTime()));
  }
  const links = change.links ?? sources.map(({ revision }) => ({ revision, kind: "supports" as const }));
  requireValid(Array.isArray(links) && links.length === sources.length &&
    links.every(link => sources.some(row => row.revision === link.revision) && link.kind !== "contradicts"));
  const plan = Object.hasOwn(change, "followUp") ? await planReview(context, input, links) : undefined;
  const event = { subject, scope, requestId, expectedRevision, from: now, until: null, assertion: assertion ?? target!.assertion };
  reviseMemory(createMemory(scope), scope, { ...event, expectedRevision: 0 }, now);
  const prior = evidence.find(row => memoryKey({ ...event, assertion: row.assertion, subject: row.subject }) === memoryKey(event));
  if (action === "save" && prior) return conflict;
  if (action === "correct" && prior !== target && (prior || target?.assertion.kind !== "tentative")) return conflict;
  const command: Write = { op: "write", scope, event, links, ...(due && { dueAt: due.from }) };
  if ((await tx.all("SELECT 1 FROM receipts WHERE request=?", [fingerprint(key, "request", requestId)])).length ||
      !await dependencies(tx, command, now)) return conflict;
  if (assertion && !fitsAfterApproval(input, evidence, {
    revision: current.revision + 1, subject, learnedAt: now, assertion, links,
    ...(followUp && { followUp }), ...(due && { due }), ...(nextStep && { nextStep }), ...(reason && { reason }),
  }, now)) return conflict;
  view.proposal = { action, subject, links, ref: fingerprint(key, "review", id),
      ...(plan?.occasion && { occasion: plan.occasion }),
      ...(target && { target: target.revision }), ...(assertion && { assertion }), ...(followUp && { followUp }), ...(due && { due }) };
  if (selection === "subject" && (action === "forget" || action === "correct")) {
    const affected = await impact(tx, key, now, { action, target: target!.revision });
    view.proposal.impact = affected.result;
    view.proposal.ref = fingerprint(key, "review", JSON.stringify([id, action, affected.result, affected.digest]));
  }
  if (!approved) return view;
  if (!isDeepStrictEqual(approved, view)) return conflict;
  if (action === "forget") {
    const revision = await forget(context!, target!.revision, requestId);
    return { status: "forgotten", revision, id };
  }
  const receipt = await write(tx, key, current, command, now, true);
  if (receipt.status !== "ok") return conflict;
  const { revision } = receipt;
  if (target?.assertion.kind === "tentative") await erase(tx, key, target.revision);
  await tx.run("INSERT INTO reviewed VALUES(?,?)", [revision, JSON.stringify({ due, reason, nextStep, followUp })]);
  if (plan) await tx.run("INSERT INTO follow_ups(revision,eligible,cutoff,grantEpoch) VALUES(?,?,?,?)",
    [revision, plan.eligible, due!.until, plan.grant]);
  if (followUp?.kind === "reminder") await queueReminder(context!, input.lease.epoch, revision, due!, followUp.anchor);
  if (followUp?.kind === "promise") await bindPromise(tx, revision, promiseKey(key, followUp.reference, followUp.revision));
  return { status: "saved", revision, id };
}
