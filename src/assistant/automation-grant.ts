import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { safeRootPath, writeJsonFile } from "../core/infra/fs.ts";
import type { Grant, RuleDraft } from "../shared/assistant-automation.ts";
import { uuid } from "../shared/assistant-simulation.ts";
import { authorization } from "./automation-ledger.ts";
import { upcomingRuns } from "./automation.ts";
import { policyDigest } from "./inbox-policy.ts";

const file = "data/state/sam-automation.json";
export const limit = 100;
type Binding = { projectId: string; taskId: string };
export type Entry = {
  label?: string;
  recovered?: boolean;
  budget?: string;
  replacement?: { original: number; instant: number };
  mode?: "paused" | "retired" | "active";
  state: "active" | "revoked"; grant: Grant; draft: RuleDraft; nextRun: number | null;
  recordedAt: number; confirmationId: string; binding: string;
};
type RecordSet = { version: 1; owner: string; history: Entry[] };

function read(root: string, name: string, size: number) {
  const path = safeRootPath(root, name);
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > size) throw Error("Invalid automation record");
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function records(root: string, owner: string): RecordSet {
  const stored = read(root, file, 512_000) as RecordSet & { checksum: string };
  if (stored === undefined) return { version: 1, owner, history: [] };
  const { history, checksum } = stored;
  const data = { version: 1, owner, history } as const;
  if (!Array.isArray(history) || !history.length || history.length > limit || checksum !== digest(data) ||
      !isDeepStrictEqual(stored, { ...data, checksum })) throw Error("Invalid automation history");
  return data;
}

export async function appendRecord(root: string, current: RecordSet, entry: Entry) {
  if (current.history.length >= limit) throw Error("Automation history full");
  // A new approval changes the execution authority, not the review's read budget.
  const prior = current.history.slice().reverse().find(row => row.binding === entry.binding && row.state === "active");
  const receipt = prior && entry.state === "active"
    ? { ...entry, budget: prior.budget ?? authorization(reviewWatch(current.owner, prior)) } : entry;
  const data = { ...current, history: [...current.history, receipt] };
  await writeJsonFile(root, file, { ...data, checksum: digest(data) });
  if (!isDeepStrictEqual(records(root, current.owner), data)) throw Error("Automation receipt unavailable");
}

export function offer(root: string, current: RecordSet, draft: RuleDraft, binding: Binding, now: number) {
  const permit = read(root, "data/state/sam-automation-grant.json", 2048) as Grant & { id: string };
  const { project, target, generation, workflowDigest } = draft.scope;
  const expected = {
    version: 1, id: permit?.id, owner: current.owner, project, target, generation, workflowDigest,
    projectId: binding.projectId, taskId: binding.taskId, policyDigest, source: "engineering.review-status",
    action: "private.inbox", filter: "awaiting_review", days: permit?.days, maxActive: 1, expiresAt: permit?.expiresAt,
  };
  if (!permit || !uuid(permit.id) || !Number.isSafeInteger(permit.expiresAt) || permit.expiresAt <= now ||
      !["daily", "weekdays"].includes(permit.days) || !isDeepStrictEqual(permit, expected) ||
      draft.policyDigest !== policyDigest || draft.source !== expected.source || draft.action !== expected.action ||
      draft.filter !== expected.filter || draft.enabled !== false) {
    return { reason: "Approve private reminders for this linked review before enabling it." };
  }
  if (permit.days === "weekdays" && draft.trigger.days === "daily") {
    return { reason: "Daily checks need your approval for weekends. Your current permission covers weekdays only." };
  }
  const last = current.history.at(-1);
  const key = digest([binding.projectId, binding.taskId, project, target, generation]);
  if (last?.state === "active" && last.grant.expiresAt > now && last.binding !== key) {
    return { reason: "Revoke the existing reminder before enabling a different one." };
  }
  if (current.history.length > limit - 2) return { reason: "The simulator has no more revision space." };
  const runs = upcomingRuns(draft.trigger, now);
  const nextRun = runs[0]?.instant;
  if (!nextRun || nextRun >= permit.expiresAt || !isDeepStrictEqual(runs.map(run => run.label), draft.preview.runs)) {
    return { reason: "Refresh the preview and check permission for the next run." };
  }
  const grant: Grant = {
    authority: permit.id, revision: (last?.grant.revision ?? 0) + 1, expiresAt: permit.expiresAt,
    maxActive: 1, days: permit.days, revoke: "Select Revoke reminder on the activation receipt.",
  };
  return { grant, nextRun, binding: key, previous: digest(current) };
}

export function reviewWatch(owner: string, entry: Entry) {
  const { project, target, generation, workflowDigest } = entry.draft.scope;
  return { owner, id: entry.binding, revision: entry.grant.revision, authority: entry.grant.authority,
    expiresAt: entry.grant.expiresAt, project, target, generation, workflowDigest,
    trigger: { kind: "local" as const, ...entry.draft.trigger }, nextRun: entry.replacement?.instant ?? entry.nextRun,
    ...(entry.budget ? { budget: entry.budget } : {}),
    ...(entry.replacement ? { original: entry.replacement.original } : {}) };
}

export function confirmedEntry(root: string, owner: string, binding: Binding, now: number) {
  const saved = records(root, owner);
  const entry = saved.history.at(-1);
  if (!entry || entry.state !== "active" || !uuid(entry.confirmationId) || !Number.isSafeInteger(now) ||
      entry.recordedAt > now || entry.grant.expiresAt <= now || !entry.nextRun) return;
  // Rebuild the originally accepted terms against today's enrollment. A receipt alone grants nothing.
  const prior = { ...saved, history: saved.history.slice(0, -1) };
  const proposal = offer(root, prior, entry.draft, binding, entry.recordedAt);
  if (proposal.binding !== entry.binding || proposal.nextRun !== entry.nextRun ||
      !isDeepStrictEqual(proposal.grant, entry.grant)) return;
  return { ...entry, nextRun: entry.nextRun };
}

// This fixture models a separately confirmed subscription. A clock grant cannot authorize event delivery.
export function confirmedEvent(root: string, owner: string, source: Binding & {
  enrollment: string; resource: string; generation: number;
}, now: number) {
  if (read(root, "data/state/sam-automation-grant.json", 2048) !== undefined) return;
  const prior = records(root, owner).history.at(-1);
  if (prior?.state === "active" && prior.grant.expiresAt > now) return;
  const value = read(root, "data/state/sam-automation-event.json", 2048) as {
    id: string; authority: string; revision: number; confirmationId: string; confirmedAt: number;
    expiresAt: number; workflowDigest: string; fromRevision: number;
  } | undefined;
  if (!value) return;
  const { id, authority, revision, confirmationId, confirmedAt, expiresAt, workflowDigest, fromRevision } = value;
  const expected = { version: 1, id, authority, revision, confirmationId, confirmedAt, expiresAt,
    owner, project: source.enrollment, target: source.resource, projectId: source.projectId, taskId: source.taskId,
    generation: source.generation, workflowDigest, policyDigest, source: "engineering.review-status",
    trigger: "change", filter: "awaiting_review", action: "private.inbox", maxActive: 1, fromRevision };
  if (!isDeepStrictEqual(value, expected) || ![id, authority, confirmationId].every(uuid) ||
      ![revision, confirmedAt, expiresAt, now, fromRevision].every(Number.isSafeInteger) ||
      revision < 1 || confirmedAt < 0 || fromRevision < 0 || confirmedAt > now || expiresAt <= now ||
      typeof workflowDigest !== "string" || !/^[a-f0-9]{64}$/.test(workflowDigest)) return;
  return { watch: { id, owner, authority, revision, expiresAt, project: source.enrollment, target: source.resource,
    generation: source.generation, workflowDigest, trigger: { kind: "change" as const }, nextRun: null }, earliest: fromRevision };
}
