import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { safeRootPath, writeJsonFile } from "../../core/infra/fs.ts";
import { uuid, validEngineeringChoice, type EngineeringChoice } from "../../shared/assistant-simulation.ts";
import type { reviewNavigation } from "./assistant-review.ts";

type Reviews = ReturnType<typeof reviewNavigation>;
type Mapping = NonNullable<ReturnType<Reviews["match"]>>;
const verb = "review_feature";
type Permit = {
  projectId: string; taskId: string;
  id: string; verb: typeof verb; project: string; target: string; generation: number;
  workflowDigest: string; expiresAt: number;
};

function localRecord(root: string, name: string) {
  const file = safeRootPath(root, name);
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 2048) throw Error("Invalid simulator record");
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function permission(root: string, mapping: Mapping) {
  if (process.env["HARNESS_SAM_HANDOFF"] !== "1") return;
  try {
    const value = localRecord(root, "data/state/sam-handoff.json") as Permit;
    if (value && Object.keys(value).length === 9 && uuid(value.id) && value.verb === verb &&
        value.projectId === mapping.projectId && value.taskId === mapping.taskId &&
        value.generation === mapping.generation && value.project === mapping.project &&
        value.target === mapping.choice.target && value.workflowDigest === mapping.workflowDigest &&
        Number.isSafeInteger(value.expiresAt) && value.expiresAt > Date.now()) return value;
  } catch {
    return;
  }
  return;
}

type Request = { version: 1; sessionId: string; choice: EngineeringChoice; verb: string } &
  ({ operation: "preview" } | { operation: "cancel"; confirmationId: string } |
    { operation: "confirm"; confirmationId: string; preview: unknown });

function valid(value: unknown): value is Request {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Request;
  if (item.version !== 1 || !uuid(item.sessionId) || !validEngineeringChoice(item.choice) ||
      typeof item.verb !== "string" || !item.verb || item.verb.length > 64) return false;
  const count = Object.keys(item).length;
  if (item.operation === "preview") return count === 5;
  if (!uuid(item.confirmationId)) return false;
  return item.operation === "cancel" ? count === 6 :
    item.operation === "confirm" && count === 7 && Object.hasOwn(item, "preview");
}

function details(mapping: Mapping, permit: Permit) {
  const { project, target, workflowDigest, generation } = permit;
  const revision = mapping.choice.revision;
  const intent = createHash("sha256").update(JSON.stringify([verb, mapping.checkpoint])).digest("hex");
  const preview = { intent, verb, project, target, revision, workflowDigest, grant: permit.id };
  return { preview, audit: { ...preview, version: 1, generation, mode: "dry-run" } };
}

function recorded(audit: ReturnType<typeof details>["audit"], value: unknown) {
  const { receiptId, recordedAt } = value as { receiptId: string; recordedAt: number };
  if (!uuid(receiptId) || !Number.isSafeInteger(recordedAt) ||
      !isDeepStrictEqual(value, { ...audit, receiptId, recordedAt })) throw Error("Invalid receipt");
  return { status: 200, data: { state: "recorded", intent: audit.intent, receiptId } };
}

// The existing feedback lock covers all tabs and server instances sharing the disposable root.
export function handoffSimulation(root: string, reviews: Reviews) {
  let pending: { confirmationId: string; mapping: Mapping; permit: Permit } | undefined;

  function available(sessionId: string, choice: EngineeringChoice) {
    const mapping = reviews.match(sessionId, choice);
    return !!mapping && !!permission(root, mapping);
  }

  async function submit(sessionId: string, input: unknown) {
    const stale = { status: 409, data: { error: "stale_handoff" } };
    if (!valid(input)) return { status: 422, data: { error: "invalid_handoff" } };
    if (input.sessionId !== sessionId) return { status: 401, data: { error: "session_mismatch" } };
    if (input.verb !== verb) return { status: 200, data: { state: "clarify" } };
    const mapping = reviews.match(sessionId, input.choice);
    if (!mapping) return stale;
    if (input.operation !== "preview") {
      if (!pending || pending.mapping !== mapping || pending.confirmationId !== input.confirmationId) return stale;
      if (input.operation === "cancel") {
        pending = undefined;
        return { status: 200, data: { state: "cancelled" } };
      }
    }
    const challenge = pending;
    pending = undefined;
    if (!await reviews.verify(sessionId, input.choice)) return stale;
    const permit = permission(root, mapping);
    if (!permit || mapping.expires <= Date.now() ||
        (input.operation === "confirm" && !isDeepStrictEqual(permit, challenge?.permit))) return stale;
    const { preview, audit } = details(mapping, permit);
    if (input.operation === "confirm" && !isDeepStrictEqual(input.preview,
      { state: "preview", confirmationId: input.confirmationId, ...preview })) return stale;
    const file = `data/state/sam-handoffs/${preview.intent}.json`;
    const existing = localRecord(root, file);
    if (existing !== undefined) return recorded(audit, existing);
    if (input.operation === "preview") {
      const confirmationId = randomUUID();
      pending = { confirmationId, mapping, permit };
      return { status: 200, data: { state: "preview", confirmationId, ...preview } };
    }
    const receipt = { ...audit, receiptId: randomUUID(), recordedAt: Date.now() };
    await writeJsonFile(root, file, receipt);
    const saved = localRecord(root, file);
    if (!isDeepStrictEqual(saved, receipt)) throw Error("Receipt readback failed");
    return recorded(audit, saved);
  }

  return { available, submit };
}
