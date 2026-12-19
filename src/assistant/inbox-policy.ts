import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { safeRootPath, writeJsonFile } from "../core/infra/fs.ts";
import { uuid, type FeedbackState, type Proposal } from "../shared/assistant-simulation.ts";

const file = "data/state/sam-local-draft.json";
const policy = {
  version: 1, operations: ["preview", "confirm", "cancel"], capability: "simulation.save-local-draft",
  maxDrafts: 1, lifetimeMs: 120_000,
  denials: ["authority_denied", "invalid_action", "session_mismatch", "stale_proposal", "confirmation_required", "draft_quota"],
} as const;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export const policyDigest = digest(policy);
export const previewPolicy = { policyDigest, allowed: policy.operations.includes("preview"), lifetimeMs: policy.lifetimeMs };
type Request = {
  version: 1; proposalId: string; expectedRevision: number; sessionId: string;
} & ({ operation: "preview" } | { operation: "confirm" | "cancel"; confirmationId: string });

function registered(input: unknown): input is Request {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const item = input as Request;
  if (item.version !== policy.version || !uuid(item.sessionId) || typeof item.proposalId !== "string" ||
    !Number.isSafeInteger(item.expectedRevision) || !policy.operations.includes(item.operation)) return false;
  return item.operation === "preview" ? Object.keys(item).length === 5 :
    Object.keys(item).length === 6 && uuid(item.confirmationId);
}

async function readRecord(root: string) {
  try {
    const record: unknown = JSON.parse(await readFile(safeRootPath(root, file), "utf8"));
    if (!record || typeof record !== "object" || !("status" in record)) throw Error("Invalid draft record");
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function deny(status: number, error: typeof policy.denials[number]) {
  return { status, data: { error } };
}

// The caller holds the feedback lock across the authority check, replacement and readback.
export async function inboxAction(root: string, proposal: Proposal, feedback: FeedbackState,
  state: Proposal["state"], now: number, input: unknown) {
  if (!registered(input)) return deny(422, "invalid_action");
  if (input.sessionId !== feedback.sessionId) return deny(401, "session_mismatch");
  if (proposal.mode !== "simulation" || state !== "pending" || input.proposalId !== proposal.id ||
    input.expectedRevision !== proposal.revision) return deny(409, "stale_proposal");

  const record = await readRecord(root);
  if (process.env["HARNESS_SAM_SIMULATION"] !== "1" || process.env["HARNESS_SAM_FEEDBACK"] !== "1") {
    return deny(403, "authority_denied");
  }
  if (record?.status === "saved") return deny(409, "draft_quota");
  if (record && record.status !== "pending" && record.status !== "cancelled") throw Error("Unknown draft state");

  const { from, destination, detail, revision } = proposal;
  const preview = { from, destination, detail, revision };
  const binding = (confirmationId: string, issued: number) => ({
    status: "pending", issued, policyDigest, seal: digest([confirmationId, issued, policyDigest, proposal, feedback]),
  });
  if (input.operation === "preview") {
    const confirmationId = randomUUID();
    await writeJsonFile(root, file, binding(confirmationId, now));
    return { status: 200, data: { ...preview, confirmationId } };
  }
  if (!record || !("issued" in record) || typeof record.issued !== "number" ||
    !Number.isSafeInteger(record.issued) || now < record.issued || now - record.issued >= policy.lifetimeMs ||
    !isDeepStrictEqual(record, binding(input.confirmationId, record.issued))) {
    return deny(403, "confirmation_required");
  }
  const result = input.operation === "cancel" ? { status: "cancelled" } :
    { status: "saved", policyDigest, proposalId: proposal.id, preview, savedAt: now };
  await writeJsonFile(root, file, result);
  if (!isDeepStrictEqual(await readRecord(root), result)) throw Error("Draft readback failed");
  return { status: 200, data: { status: result.status, confirmationId: input.confirmationId } };
}
