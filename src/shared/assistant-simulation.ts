import type { ManagedRule } from "./assistant-lifecycle.ts";
import type { Grant } from "./assistant-automation.ts";

export interface Observation {
  account: string;
  source: "email" | "calendar";
  resource: string;
  revision: number;
  occurrence: string;
  observedAt: string;
  changedAt: string;
  start: string;
  end: string;
  zone: string;
  tombstone: boolean;
  caption: string;
  label: string;
  value: string;
}

export interface Proposal {
  id: string;
  revision: number;
  title: string;
  summary: string;
  brief: string;
  heading: string;
  suggestion: string;
  reason: string;
  destination: string;
  from: string;
  detail: string;
  limit: string;
  freshness: string;
  consequence: [string, string];
  evidence: { resource: string; revision: number }[];
  state: "pending" | "rated" | "rejected" | "withdrawn" | "deferred" | "expired";
  mode: "simulation";
  priority: "normal";
  validUntil: string;
}

export interface EngineeringChoice {
  source: "engineering";
  target: string;
  revision: number;
  mapping: string;
}

export function validEngineeringChoice(value: unknown): value is EngineeringChoice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as EngineeringChoice;
  return Object.keys(item).length === 4 && item.source === "engineering" && uuid(item.target) &&
    Number.isSafeInteger(item.revision) && item.revision > 0 &&
    typeof item.mapping === "string" && /^[a-f0-9]{64}$/.test(item.mapping);
}

export interface AssistantSimulation {
  lifecycle?: ManagedRule | null;
  automation?: true;
  reminder?: Grant;
  handoff?: true;
  engineering?: EngineeringChoice;
  version: 1;
  mode: "simulation";
  authorized: true;
  feedback?: FeedbackState;
  simulatedNow?: number;
  observations: Observation[];
  proposal: Proposal;
  raw: string;
  scope: { surfaceId: string; refs: string[]; revision: number };
  rows: { label: string; value: string }[];
}

export interface Feedback {
  version: 1;
  sessionId: string;
  requestId: string;
  proposalId: string;
  expectedRevision: number;
  decision: "would_approve" | "dismiss";
}

export interface FeedbackReceipt extends Feedback {
  receivedAt: string;
}

export const withdrawal = {
  occurrence: "appointment1", supersededRevision: 1, revision: 2, blocked: true,
  reason: "Your dentist appointment was cancelled. The delivery no longer overlaps."
} as const;

export const simulatedStart = Date.parse("2026-12-17T09:05:00+01:00");
export const simulatedZone = "Europe/Amsterdam";

export function wakeChoices(start: number, deadline: number): string[] {
  return [10, 25].map(minutes => start + minutes * 60000)
    .filter(time => time < deadline).map(time => new Date(time).toISOString());
}

export function wakeLabel(instant: string, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, hour: "2-digit", minute: "2-digit", timeZoneName: "longOffset"
  }).format(new Date(instant));
}

export interface Deferral extends Omit<Feedback, "decision"> {
  decision: "defer";
  zone: string;
  wakeAt: string;
}

export interface FeedbackState {
  wake?: Deferral & { consumedAt: string | null };
  withdrawal?: typeof withdrawal;
  sessionId: string;
  receipt: FeedbackReceipt | null;
}

export function uuid(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function validIdentity(item: Omit<Feedback, "decision">): boolean {
  return item.version === 1 && uuid(item.sessionId) && uuid(item.requestId) &&
    typeof item.proposalId === "string" && item.proposalId.length > 0 && item.proposalId.length <= 128 &&
    Number.isSafeInteger(item.expectedRevision) && item.expectedRevision > 0;
}

export function validFeedback(value: unknown): value is Feedback {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 6) return false;
  const item = value as Feedback;
  return validIdentity(item) && (item.decision === "would_approve" || item.decision === "dismiss");
}

export function validDeferral(value: unknown, proposal: Proposal): value is Deferral {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 8) return false;
  const item = value as Deferral;
  return validIdentity(item) && item.decision === "defer" && item.zone === simulatedZone &&
    wakeChoices(simulatedStart, Date.parse(proposal.validUntil)).includes(item.wakeAt);
}

export function feedbackState(value: FeedbackState, proposal: Proposal, now = simulatedStart): Proposal["state"] | null {
  if (!value || !uuid(value.sessionId) || !Number.isSafeInteger(now) || now < simulatedStart) return null;
  if (Object.hasOwn(value, "withdrawal")) {
    const { withdrawal: saved, ...original } = value;
    if (!saved || Object.keys(saved).length !== Object.keys(withdrawal).length ||
        !Object.entries(withdrawal).every(([key, expected]) => saved[key as keyof typeof withdrawal] === expected)) return null;
    return feedbackState(original, { ...proposal, revision: saved.supersededRevision }, now) ? "withdrawn" : null;
  }
  const { wake } = value;
  const deadline = Date.parse(proposal.validUntil);
  if (Object.keys(value).length !== (wake ? 3 : 2)) return null;
  if (wake) {
    const { consumedAt, ...request } = wake;
    if (!validDeferral(request, proposal) || request.sessionId !== value.sessionId || request.proposalId !== proposal.id ||
        request.expectedRevision !== proposal.revision || value.receipt?.requestId === request.requestId) return null;
    if (consumedAt === null) {
      if (value.receipt !== null) return null;
      if (now >= deadline) return "expired";
      return now < Date.parse(request.wakeAt) ? "deferred" : "pending";
    }
    const time = Date.parse(consumedAt);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== consumedAt ||
        time < Date.parse(request.wakeAt) || time >= deadline || time > now) return null;
  }
  if (value.receipt === null) return now >= deadline ? "expired" : "pending";
  if (!value.receipt) return null;
  const { receivedAt, ...item } = value.receipt;
  if (!validFeedback(item) || item.sessionId !== value.sessionId || item.proposalId !== proposal.id ||
      item.expectedRevision !== proposal.revision || typeof receivedAt !== "string" ||
      !Number.isFinite(Date.parse(receivedAt)) || new Date(receivedAt).toISOString() !== receivedAt) return null;
  return item.decision === "dismiss" ? "rejected" : "rated";
}

export function withdrawnSimulation(data: AssistantSimulation, feedback: FeedbackState): AssistantSimulation {
  const { revision, reason, occurrence } = withdrawal;
  const cancelledAt = "2026-12-17T09:05:00+01:00";
  const observations = data.observations.map(o => o.occurrence !== occurrence ? o : {
    ...o, revision, tombstone: true, label: "Dentist appointment", value: "Cancelled",
    changedAt: cancelledAt, observedAt: cancelledAt
  });
  return {
    ...data, feedback, observations, raw: "",
    scope: { surfaceId: "answer2", revision, refs: [] }, rows: [],
    proposal: {
      ...data.proposal, revision, state: "withdrawn", reason, summary: reason, brief: reason,
      heading: "Advice withdrawn", freshness: "Withdrawn", suggestion: "", destination: "", from: "",
      detail: "", consequence: ["Overlap", "None"],
      evidence: observations.map(({ resource, revision }) => ({ resource, revision }))
    }
  };
}
