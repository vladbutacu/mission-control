import { validateOrigins } from "./origins.ts";
import { suppression } from "./forget.ts";
import { dependencies } from "./relations.ts";
import type { Transaction } from "../../../core/storage/transactions.ts";
import { integer, label, requireValid } from "../../../memory/engine.ts";
import { createMemory, memoryKey, reviseMemory, type MemoryRevision } from "../../memory-revisions.ts";
import type { Checkpoint, Result, Write } from "./contract.ts";
import { fingerprint } from "./keys.ts";

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

// The engine needs only prior observations of the same occurrence. Global ordering and
// request uniqueness are checked independently against the transactional checkpoint.
async function transition(tx: Transaction, { scope, event }: Write, now: number) {
  const state = createMemory(scope);
  const field = memoryKey(event);
  const revisions: MemoryRevision[] = [];
  if (event.assertion.kind === "calendar") {
    const history = await tx.all<{ assertion: string; starts: number; ends: number | null; learnedAt: number }>(
      "SELECT assertion,starts,ends,learnedAt FROM evidence WHERE field=? ORDER BY revision", [field]);
    for (const { assertion, starts, ends, learnedAt } of history) {
      const expectedRevision = revisions.length;
      revisions.push({ scope, subject: event.subject, assertion: JSON.parse(assertion), from: starts, until: ends,
        requestId: "prior-" + expectedRevision, expectedRevision, revision: expectedRevision + 1, learnedAt });
    }
  }
  requireValid(label(event.requestId) && integer(event.expectedRevision));
  const next = reviseMemory({ ...state, revisions }, scope,
    { ...event, expectedRevision: revisions.length, requestId: "incoming" }, now);
  return next.revisions.length > revisions.length;
}

export async function write(tx: Transaction, key: Buffer, current: Checkpoint, command: Write, now: number, reviewed = false): Promise<Result> {
  const { event, cursor = current.cursor, progress = current.progress } = command;
  requireValid(Object.keys(command).every(name =>
    ["op", "scope", "event", "expectedEpoch", "cursor", "progress", "links", "dueAt", "expiresAt", "origins"].includes(name)));
  requireValid(integer(progress) && (command.cursor === undefined || label(command.cursor)));
  requireValid(command.expiresAt === undefined || integer(command.expiresAt));
  const tokens = await validateOrigins(tx, key, command, now);
  const request = fingerprint(key, "request", event.requestId);
  const digest = fingerprint(key, "receipt", canonical(command));
  const [prior] = await tx.all<{ digest: string; epoch: number; revision: number }>(
    "SELECT digest,epoch,revision FROM receipts WHERE request=?", [request]);
  if (prior) return prior.digest === digest
    ? { status: "ok", op: "write", epoch: prior.epoch, revision: prior.revision }
    : { status: "conflict" };
  if (event.expectedRevision !== current.revision) return { status: "conflict" };
  if ((command.cursor !== undefined || command.progress !== undefined || command.expectedEpoch !== undefined) &&
      command.expectedEpoch !== current.epoch) return { status: "conflict" };
  requireValid(progress >= current.progress);
  if (!reviewed) {
    const [protectedField] = await tx.all(`SELECT 1 FROM evidence e LEFT JOIN reviewed r USING(revision)
      WHERE (e.field=?1 AND r.revision IS NOT NULL) OR (e.field=?2 AND e.expiresAt=0) LIMIT 1`,
    [memoryKey(event), tokens.length ? null : suppression(key, memoryKey(event))]);
    if (protectedField) return { status: "conflict" };
  }
  const accepted = await transition(tx, command, now);
  const epoch = current.epoch + 1;
  const revision = current.revision + Number(accepted);
  if (!accepted) requireValid(command.links === undefined && command.dueAt === undefined);
  if (accepted) {
    if (!await dependencies(tx, command, now)) return { status: "conflict" };
    const ephemeral = event.assertion.kind === "quote" || event.assertion.kind === "tentative";
    const lifetime = 720 * 3600000;
    let expiresAt = command.expiresAt ?? null;
    if (ephemeral) {
      requireValid(event.from <= now);
      expiresAt = Math.min(expiresAt ?? Number.MAX_SAFE_INTEGER, event.from + lifetime);
    }
    requireValid(expiresAt === null || (integer(expiresAt) && expiresAt > now));
    await tx.run("INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?)", [revision, event.subject, ephemeral ? request : memoryKey(event),
      JSON.stringify(event.assertion), now, event.from, event.until, expiresAt, command.dueAt ?? null]);
    for (const token of tokens) await tx.run("INSERT INTO origin_links VALUES(?,?,?)", [revision, token, fingerprint(key, "origin-field", memoryKey(event))]);
    for (const { revision: target, kind } of command.links ?? []) {
      await tx.run("INSERT INTO edges VALUES(?,?,?)", [revision, target, kind]);
    }
    if (command.dueAt !== undefined) await tx.run("INSERT INTO jobs VALUES(?,?)", [revision, command.dueAt]);
  }
  await tx.run("INSERT INTO receipts VALUES(?,?,?,?)", [request, digest, revision, epoch]);
  await tx.run("UPDATE control SET revision=?,epoch=?,receivedAt=?,cursor=?,progress=?", [revision, epoch, now, cursor, progress]);
  return { status: "ok", op: "write", revision, epoch };
}
