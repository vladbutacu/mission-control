import type { GoogleSource } from "../../connectors/google/index.ts";
import type { SavedBriefing } from "./briefings.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { withTransaction, type Transaction } from "../../core/storage/transactions.ts";
import type { TicketJournal } from "./ticket-handoff.ts";
import type { Routine } from "./routines.ts";
import type { Reminder } from "./reminders.ts";
import type { GoogleReceipt, PersonalRecord } from "./contract.ts";
import type { Advice } from "./advice.ts";
import type { SlackSavedState } from "../../shared/assistant-slack.ts";
import type { GoogleChange, MailBacklog } from "../../connectors/google/changes.ts";
import type { DriveFile } from "../../connectors/google/drive.ts";
import { privateDatabase } from "../service/private-database.ts";

export type Feed = {
  key: string;
  cursor?: string;
  checkedAt?: number;
  interrupted?: boolean;
  pending: GoogleChange[];
  backlog?: MailBacklog;
  deferred?: { batch: number; change: GoogleChange; refs: string[] }[];
};

export type PersonalSpace = {
  grants: string[];
  records: PersonalRecord[];
  reminders?: Reminder[];
  routines?: Routine[];
  receipt?: GoogleReceipt;
  receiptSubject?: string;
  slack?: SlackSavedState;
  drive?: { revision: number; scopeId: string; documents: DriveFile[]; pending: DriveFile[]; states: Record<string, "current" | "changed" | "unavailable" | "unsupported">; shared: { fileId: string; project: string; binding: string; excerpt: string; version: string }[]; consumed: string[] };
};
export type PersonalState = { briefings?: SavedBriefing[]; ticketHandoff?: TicketJournal; feeds: Feed[]; advice?: Advice[]; spaces?: PersonalSpace[] };
export type PersonalStore = Awaited<ReturnType<typeof openPersonalStore>>;

export function findSpace(data: PersonalState, grants: string[]) {
  return data.spaces?.find(row => row.grants.length === grants.length && row.grants.every((id, i) => grants[i] === id));
}

type ReceiptSource = Pick<GoogleSource, "subject" | "email" | "grant" | "providerId" | "calendars">;

function receiptSource(receipt: GoogleReceipt, grants: string[], sources: ReceiptSource[]) {
  return sources.find(source => source.grant && grants.includes(source.grant) && (receipt.move
    ? source.providerId === "google-calendar" && source.email === receipt.move.account &&
      source.calendars.some(calendar => calendar.id === receipt.move!.calendarId)
    : source.providerId === "gmail" && source.email === receipt.reply?.account));
}

function pendingSpace(data: PersonalState, grants: string[], sources: ReceiptSource[], intent?: string) {
  return data.spaces?.find(row => row.receipt?.state === "unverified" &&
    row.receiptSubject && receiptSource(row.receipt, grants, sources)?.subject === row.receiptSubject &&
    (!intent || (row.receipt.reply?.intent ?? row.receipt.move?.intent) === intent));
}

export function visibleReceipt(data: PersonalState, grants: string[], sources: ReceiptSource[] = []) {
  return pendingSpace(data, grants, sources)?.receipt ?? findSpace(data, grants)?.receipt;
}

export function spaceFor(data: PersonalState, grants: string[]): PersonalSpace {
  const match = findSpace(data, grants);
  if (match) return match;
  const space = { grants, records: [] };
  (data.spaces ??= []).push(space);
  return space;
}

async function schema(tx: Transaction) {
  await tx.run("CREATE TABLE personal (scope TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
}

async function effectJournal(tx: Transaction) {
  await tx.run("CREATE TABLE unresolved (intent TEXT PRIMARY KEY) STRICT");
}

async function legacyOwner(tx: Transaction) {
  await tx.run("CREATE TABLE legacy_owner (scope TEXT PRIMARY KEY) STRICT");
  await tx.run("INSERT INTO legacy_owner SELECT scope FROM personal WHERE (SELECT COUNT(*) FROM personal)=1");
}

export async function openPersonalStore(directory: string, stateRoot?: string, owner = "local") {
  const { store, check } = await privateDatabase(join(directory, "personal"), stateRoot, "personal", [schema, effectJournal, legacyOwner]);
  const scope = createHash("sha256").update(JSON.stringify([stateRoot, owner])).digest("hex");
  let closed = false;
  let ownsLegacy = false;
  try {
    await withTransaction(store, async tx => {
      ownsLegacy = (await tx.all("SELECT 1 FROM legacy_owner WHERE scope=?", [scope])).length > 0;
      await tx.run("INSERT OR IGNORE INTO personal VALUES (?,?)", [scope, JSON.stringify({ feeds: [] })]);
    });
  } catch (error) {
    store.key.fill(0);
    throw error;
  }

  async function access(edit?: (data: PersonalState) => void, signal?: AbortSignal) {
    if (closed) throw Error("Personal store closed");
    signal?.throwIfAborted();
    await check();
    return withTransaction(store, async tx => {
      const [row] = await tx.all<{ state: string }>("SELECT state FROM personal WHERE scope=?", [scope]);
      if (!row || closed) throw Error("Private state unavailable");
      const data: PersonalState = JSON.parse(row.state);
      if (edit) {
        signal?.throwIfAborted();
        edit(data);
        const snapshot = JSON.stringify(data);
        if (snapshot !== row.state) await tx.run("UPDATE personal SET state=? WHERE scope=?", [snapshot, scope]);
      }
      signal?.throwIfAborted();
      if (closed) throw Error("Personal store closed");
      return data;
    });
  }

  async function receipt(grants: string[], outcome: GoogleReceipt, key: string | undefined, current: () => boolean, sources: ReceiptSource[] = []) {
    await check();
    return withTransaction(store, async tx => {
      if (closed || !current()) return false;
      const [row] = await tx.all<{ state: string }>("SELECT state FROM personal WHERE scope=?", [scope]);
      if (!row) return false;
      const data: PersonalState = JSON.parse(row.state);
      const subject = receiptSource(outcome, grants, sources)?.subject;
      const space = spaceFor(data, grants);
      const pending = pendingSpace(data, grants, sources, key) ?? pendingSpace(data, grants, sources);
      const previous = pending?.receipt ?? space.receipt;
      const pendingIntent = previous?.reply?.intent ?? previous?.move?.intent;
      if (pendingIntent && previous?.state === "unverified" && !(key === pendingIntent &&
          ((outcome.reply?.intent === key || outcome.move?.intent === key) &&
            (outcome.state === "verified" || outcome.state === "rejected" || outcome.state === "stale")))) return false;
      if (key && outcome.state === "unverified" &&
          !await tx.run("INSERT OR IGNORE INTO unresolved VALUES (?)", [key])) return false;
      if (key && (outcome.state === "rejected" || (outcome.state === "verified" && !outcome.reply))) {
        await tx.run("DELETE FROM unresolved WHERE intent=?", [key]);
      }
      if (key && outcome.state === "stale" && outcome.move) await tx.run("DELETE FROM unresolved WHERE intent=?", [key]);
      const destination = pending && pending !== space && space.receipt?.state === "unverified" ? pending : space;
      if (pending && pending !== destination) {
        delete pending.receipt;
        delete pending.receiptSubject;
      }
      destination.receipt = outcome;
      if (subject) destination.receiptSubject = subject;
      else delete destination.receiptSubject;
      await tx.run("UPDATE personal SET state=? WHERE scope=?", [JSON.stringify(data), scope]);
      if (!current() || closed) throw Error("Session changed");
      return true;
    });
  }

  return { ownsLegacy, read: () => access(), update: access, receipt, close() { closed = true; store.key.fill(0); } };
}
