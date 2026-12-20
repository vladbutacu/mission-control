import { createHash, randomBytes, randomUUID } from "node:crypto";
import { exact, requireValid } from "../../memory/engine.ts";
import { viewerInput } from "./viewer-input.ts";
import type { DecisionChoice } from "./memory/correlations.ts";
import type { IncomingMessage } from "node:http";
import type { ViewerSnapshot } from "./protocol.ts";
import { decisionActions, optionsFor, type ReviewChange } from "./review-options.ts";
import type { startAdvisoryService } from "./supervisor.ts";

type Worker = Awaited<ReturnType<typeof startAdvisoryService>>;
type Controls = Pick<Worker, "read"> & Partial<Pick<Worker, "previewReview" | "adjustReview" | "chooseDecision">>;
type Action = ReviewChange["action"] | DecisionChoice["action"];
type Binding = { ref: string; hash: string; allowed: Action[] };
export type CheckSession = {
  checks?: Map<string, Binding>;
  check?: { review: string; expiresAt: number; binding: Binding; action: Action; body?: string; approval?: string };
  receipt?: { review: string; expiresAt: number };
};

function code() {
  return randomBytes(24).toString("base64url");
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function projectChecks(session: CheckSession, snapshot: ViewerSnapshot): ViewerSnapshot {
  const prior = new Map([...session.checks ?? []].map(([key, row]) => [row.hash, key]));
  const bindings = new Map<string, Binding>();
  function bind(ref: string, value: unknown, allowed: Binding["allowed"]) {
    const hash = digest(value);
    const key = prior.get(hash) ?? code();
    bindings.set(key, { ref, hash, allowed });
    return key;
  }
  const reviews = snapshot.reviews?.map(row => ({ ...row, ref: bind(row.ref, row, optionsFor(row)) }));
  const notices = snapshot.notices?.map(row => row.title ?
    { ...row, manage: bind(row.ref, row, ["stopReminder"]) } : row);
  const items = snapshot.items.map(row => {
    if (row.decision) {
      const allowed: Action[] = ["rate", "reject", "defer"];
      if (row.decision.draft) allowed.push("edit");
      return { ...row, decision: { ...row.decision, ref: bind(row.decision.ref, row, allowed) } };
    }
    return row.followUp ? { ...row, followUp: {
      ...row.followUp, ref: bind(row.followUp.ref, row, decisionActions),
    } } : row;
  });
  session.checks = bindings;
  if (session.check && ![...bindings.values()].some(entry => entry.hash === session.check?.binding.hash)) delete session.check;
  return { ...snapshot, items, ...(reviews && { reviews }), ...(notices && { notices }) };
}

async function draft(req: IncomingMessage) {
  const value = await viewerInput(req);
  exact(value, "body");
  requireValid(typeof value.body === "string" && value.body.trim() && value.body.length <= 4096);
  return value.body as string;
}

export async function reviewControl(service: Controls, session: CheckSession, req: IncomingMessage, valid: () => boolean,
  finish: (status: number, data?: unknown) => void) {
  const header = (name: string) => {
    const fields = req.headersDistinct[name];
    return fields?.length === 1 ? fields[0] : undefined;
  };
  const preparing = req.url === "/v1/reviews/preview";
  const allowed = preparing ? ["x-target", "x-action"] : ["x-review"];
  if (Object.keys(req.headersDistinct).some(key => key.startsWith("x-") && !allowed.includes(key)) ||
      allowed.some(key => !header(key))) return finish(422);

  async function current(binding: Binding) {
    const snapshot = await service.read();
    return valid() && [...snapshot.items, ...snapshot.reviews ?? [], ...snapshot.notices ?? []]
      .some(row => digest(row) === binding.hash);
  }

  if (preparing) {
    const binding = session.checks?.get(header("x-target")!);
    const action = binding?.allowed.find(name => name === header("x-action"));
    if (!binding || !action) return finish(403);
    const body = action === "edit" ? await draft(req).catch(() => null) : undefined;
    if (body === null) return finish(422);
    if (!await current(binding)) return finish(409);
    const preview = { review: code(), expiresAt: Date.now() + 30000, ...(body && { body }) };
    if (action === "forget" || action === "abandon") {
      const effect = await service.previewReview?.(binding.ref, action);
      if (!effect || !valid() || Date.now() >= preview.expiresAt) return finish(409);
      session.check = { ...preview, binding, action, approval: effect.approval };
      return finish(200, { ...preview, impact: effect.impact });
    }
    session.check = { ...preview, binding, action };
    return finish(200, preview);
  }
  const check = session.check;
  if (req.url === "/v1/reviews/confirm" && session.receipt && session.receipt.review === header("x-review") &&
      Date.now() < session.receipt.expiresAt && valid()) return finish(204);
  if (!check || check.review !== header("x-review")) return finish(409);
  delete session.check;
  if (req.url === "/v1/reviews/cancel") return finish(204);
  const fresh = () => valid() && Date.now() < check.expiresAt;
  if (!fresh() || !await current(check.binding)) return finish(409);
  const { action, body, binding: { ref } } = check;
  if (action === "rate" || action === "reject" || action === "defer" || action === "edit") {
    const changed = await service.chooseDecision?.({ ref, action, requestId: randomUUID(), ...(body && { body }) }, fresh);
    if (changed) session.receipt = { review: check.review, expiresAt: check.expiresAt };
    return finish(changed ? 204 : 409);
  }
  const changed = await service.adjustReview?.({ ref, action, ...(check.approval && { approval: check.approval }) }, fresh);
  return finish(changed ? 204 : 409);
}
