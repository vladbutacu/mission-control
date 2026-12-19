import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { appendRecord, offer, records } from "../../assistant/automation-grant.ts";
import type { AutomationReply, Grant } from "../../shared/assistant-automation.ts";
import { uuid, validEngineeringChoice, type EngineeringChoice } from "../../shared/assistant-simulation.ts";
import type { reviewNavigation } from "./assistant-review.ts";

type Reviews = ReturnType<typeof reviewNavigation>;
type Preview = Extract<AutomationReply, { kind: "preview" }>;
type Request = { version: 1; sessionId: string } &
  ({ operation: "confirm" | "refuse"; choice: EngineeringChoice; preview: unknown } | { operation: "revoke"; choice?: EngineeringChoice; grant: Grant });

function valid(value: unknown): value is Request {
  if (!value || typeof value !== "object") return false;
  const item = value as Request;
  if (item.version !== 1 || !uuid(item.sessionId)) return false;
  const size = Object.keys(item).length;
  if (item.operation === "revoke" && !Object.hasOwn(item, "choice")) return size === 4 && Object.hasOwn(item, "grant");
  return size === 5 && validEngineeringChoice(item.choice) && (item.operation === "revoke" ? Object.hasOwn(item, "grant") :
    (item.operation === "confirm" || item.operation === "refuse") && Object.hasOwn(item, "preview"));
}

const stale = { status: 409, data: { error: "stale_consent" } };

// All three operations run under the feedback lock, including the final authority read and receipt write.
export function automationConsent(root: string, reviews: Reviews, managed = false) {
  let pending: { preview: Preview; choice: EngineeringChoice; sessionId: string; terms: ReturnType<typeof offer> } | undefined;

  function receipt(sessionId: string, now: number) {
    const last = records(root, sessionId).history.at(-1);
    if (last?.state === "active" && last.grant.expiresAt > now) {
      return last.grant;
    }
    return undefined;
  }

  function prepare(sessionId: string, choice: EngineeringChoice, preview: Preview, now: number) {
    const mapping = reviews.match(sessionId, choice);
    if (!mapping) throw Error("Review expired");
    const current = records(root, sessionId);
    const last = current.history.at(-1);
    if (managed && last?.state === "active" && last.grant.expiresAt > now) {
      preview.consent = { kind: "approval_required", reason: "You already have a review reminder. Open Schedule to change it." };
      return;
    }
    const terms = offer(root, current, preview.draft, mapping, now);
    if (!terms.grant) {
      preview.consent = { kind: "approval_required", reason: terms.reason };
      return;
    }
    preview.consent = { kind: "confirm", confirmationId: randomUUID(), grant: terms.grant };
    pending = { preview, choice, sessionId, terms };
  }

  async function submit(sessionId: string, input: unknown, clock: () => number) {
    if (!valid(input)) return { status: 422, data: { error: "invalid_consent" } };
    if (sessionId !== input.sessionId) return { status: 401, data: { error: "session_mismatch" } };
    if (process.env["HARNESS_SAM_ACTIVATION"] !== "1") return stale;
    if (input.operation === "revoke") {
      const current = records(root, sessionId);
      const last = current.history.at(-1);
      if (last?.state !== "active" || !isDeepStrictEqual(last.grant, input.grant)) return stale;
      await appendRecord(root, current, { ...last, state: "revoked", nextRun: null, recordedAt: clock() });
      pending = undefined;
      return { status: 200, data: { state: "revoked", grant: last.grant } };
    }
    const challenge = pending;
    if (!challenge || challenge.sessionId !== sessionId || !isDeepStrictEqual(input.choice, challenge.choice) ||
        !isDeepStrictEqual(input.preview, challenge.preview)) return stale;
    pending = undefined;
    const { consent, draft } = challenge.preview;
    if (consent?.kind !== "confirm") return stale;
    if (input.operation === "refuse") return { status: 200, data: { state: "refused", grant: consent.grant, confirmationId: consent.confirmationId } };
    const signal = await reviews.verify(sessionId, input.choice);
    if (!signal) return stale;
    const { project, target, generation, workflowDigest, revision } = signal;
    if (!isDeepStrictEqual(draft.scope, { project, target, generation, workflowDigest, revision })) return stale;
    const current = records(root, sessionId);
    const now = clock();
    const fresh = offer(root, current, draft, signal, now);
    if (!fresh.grant || !isDeepStrictEqual(challenge.terms, fresh)) return stale;
    await appendRecord(root, current, {
      state: "active", grant: fresh.grant, draft, nextRun: fresh.nextRun, binding: fresh.binding,
      recordedAt: now, confirmationId: consent.confirmationId,
    });
    return { status: 200, data: { state: "active", grant: fresh.grant, confirmationId: consent.confirmationId } };
  }

  return { receipt, prepare, submit, clear() { pending = undefined; } };
}
