import { calendarOrder, instance, type AgendaEntry } from "./google-calendar.ts";
import { isDeepStrictEqual } from "node:util";
import type { Transaction } from "../../core/storage/transactions.ts";
import { exact, requireValid } from "../../memory/engine.ts";
import { suggestions, transcript, type Coverage, type Observation, type Resource,
  type Suggestion, type SyncInput, type SyncResult } from "./google-batch.ts";
import { validateGoogle, type GoogleRequest, type GoogleResult, type Permissions } from "./google.ts";
import { fingerprint } from "./memory/keys.ts";
import type { ViewerItem } from "./protocol.ts";

type Access = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
type Saved = { instance?: string; deletedThread?: string; item: Observation; version: number; advice?: Suggestion };
type Progress = { digest?: string; checkpoint?: string; through?: string; rebuild?: boolean; gap: boolean;
  retry?: number; records: Saved[]; sequence: number };

export async function registerBatches(tx: Transaction) {
  await tx.run("CREATE TABLE google_batches(query TEXT PRIMARY KEY, data TEXT NOT NULL)");
}
function key(resource: Resource, calendarVersion: 1 | 2 = 2) {
  return resource === "mailbox" ? "gmail:v1:mailbox:no-spam-trash" :
    `calendar:v${calendarVersion}:single:deleted:Europe/Amsterdam:${resource}`;
}

function validDeadline(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime());
}

async function deadlines(tx: Transaction, version: 1 | 2) {
  const [grant] = await tx.all<{ gmail: number; calendar: "primary" | "family" | null }>(
    "SELECT gmail,calendar FROM google_access,control WHERE subject=slot AND revoked=0");
  const resources: Resource[] = [];
  if (version === 2 && grant?.gmail === 1) resources.push("mailbox");
  if (grant?.calendar) resources.push(grant.calendar);
  const active = new Map<Resource, number>();
  for (const resource of resources) {
    const [row] = await tx.all<{ retry: unknown }>(`SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.retry') END AS retry
      FROM google_batches WHERE query=?`, [key(resource, version)]);
    const retry = row?.retry;
    if (validDeadline(retry) && retry > Date.now()) {
      active.set(resource, retry);
    }
  }
  return active;
}

export async function upgradeCalendar(tx: Transaction) {
  for (const [resource, retry] of await deadlines(tx, 1)) {
    const state = await load(tx, resource);
    if (!validDeadline(state.retry) || state.retry < retry) {
      await save(tx, resource, { ...state, retry });
    }
  }
  await tx.run("DELETE FROM google_batches WHERE query LIKE 'calendar:v1:%'");
}

export async function resetLegacyBatches(tx: Transaction) {
  const active = await deadlines(tx, 2);
  await tx.run("DELETE FROM google_batches");
  for (const [resource, retry] of active) await save(tx, resource, { gap: true, sequence: 0, records: [], retry });
}
export async function load(tx: Transaction, resource: Resource): Promise<Progress> {
  const [row] = await tx.all<{data: string}>("SELECT data FROM google_batches WHERE query=?", [key(resource)]);
  return row ? JSON.parse(row.data) : { gap: true, records: [], sequence: 0 };
}
export async function save(tx: Transaction, resource: Resource, state: Progress) {
  const data = JSON.stringify(state);
  requireValid(Buffer.byteLength(data) <= 8 * 1024 * 1024);
  await tx.run("INSERT OR REPLACE INTO google_batches VALUES(?,?)", [key(resource), data]);
}

export async function invalidateBatches(tx: Transaction, resource?: Resource) {
  const keys: Resource[] = resource ? [resource] : ["mailbox", "primary", "family"];
  for (const id of keys) {
    const state = await load(tx, id);
    if (!state.gap) await save(tx, id, { ...state, gap: true, sequence: state.sequence + 1 });
  }
}

function deletedThreadKey(slot: string, thread: string) {
  return fingerprint(Buffer.from(slot), "deleted-thread", thread);
}

function reconcile(slot: string, old: Progress, staged: Observation[], input: SyncInput, through: string) {
  requireValid(!old.through || old.through <= through);
  const records = new Map(old.records.map(row => [row.item.id, row]));
  const seen = new Set<string>();
  const ordered = input.resource === "mailbox" ? staged : calendarOrder(old.records, staged);
  for (const item of ordered) {
    requireValid(item.observed <= through);
    const previous = records.get(item.id);
    if (previous && item.kind === "occurrence" && item.observed < previous.item.observed) {
      // A late exception can identify an earlier cancellation without reviving it.
      const learned = instance(item);
      if (previous.item.change === "delete" && learned) previous.instance = learned;
      continue;
    }
    seen.add(item.id);
    if (previous) {
      const prior = previous.item;
      if (item.revision === prior.revision) {
        const restored = prior.kind === "occurrence" && prior.change === "upsert" && !prior.payload.title &&
          item.kind === "occurrence" && item.change === "upsert"
          ? { ...prior, payload: { ...prior.payload, title: item.payload.title } } : prior;
        requireValid(isDeepStrictEqual({ ...restored, observed: item.observed }, item));
        if (item.kind === "occurrence") previous.item = item;
        continue;
      }
      requireValid(item.observed >= prior.observed);
      if (item.kind === "message") requireValid(BigInt(item.revision) > BigInt(prior.revision));
      else requireValid(item.observed > prior.observed);
    }
    const key = instance(item) ?? previous?.instance;
    const deletedThread = item.kind === "message" && item.change === "delete" &&
      (previous?.item.kind === "message" && previous.item.change === "upsert"
        ? deletedThreadKey(slot, previous.item.payload.thread) : previous?.deletedThread);
    records.set(item.id, { item, ...(deletedThread && { deletedThread }), ...(key && { instance: key }), version: (previous?.version ?? 0) + 1 });
  }
  if (old.rebuild) {
    for (const { item } of old.records) requireValid(item.change === "delete" || seen.has(item.id));
  }
  for (const [id, advice] of suggestions(input)) {
    const row = records.get(id);
    if (!row || !seen.has(id) || row.item.change !== "upsert" || row.item.revision !== advice.revision) {
      throw Error("Unbound advice");
    }
    if (row.advice && !isDeepStrictEqual(row.advice, advice)) row.version++;
    row.advice = advice;
  }
  return [...records.values()];
}
function count(records: Saved[]) {
  return records.filter(row => row.item.change === "upsert").length;
}

export function batches(subject: string, access: Access, current: (tx: Transaction, epoch: number) =>
  Promise<{ permissions: Permissions; grant: number }>, refresh?: (tx: Transaction, resource: Resource) => Promise<void>) {
  async function sync(input: SyncInput, signal: AbortSignal, confirm: () => Promise<boolean>,
    authorize: (request: GoogleRequest, checkpoint: string | null, permissions: Permissions, grant: number) => Promise<GoogleResult>,
    deny: (grant: number) => Promise<void>): Promise<SyncResult> {
    const { resource, scope, epoch } = input;
    const request: GoogleRequest = { scope, epoch, deadlineMs: 1000, ...(resource === "mailbox"
      ? { operation: "messages.list", resource } as const : { operation: "events.list", resource } as const) };
    validateGoogle(request);
    const digest = fingerprint(Buffer.from(subject), "batch", JSON.stringify(input));
    const start = await access(async tx => {
      const { permissions, grant } = await current(tx, epoch);
      if (permissions.reauthorize || !(resource === "mailbox" ? permissions.gmail : permissions.calendar === resource)) return;
      const old = await load(tx, resource);
      if (old.retry && old.retry > Date.now()) return { retry: old.retry - Date.now() };
      if (!old.gap && old.digest === digest && old.checkpoint && old.through) {
        return { receipt: { state: "complete" as const, checkpoint: old.checkpoint, through: old.through, count: count(old.records) } };
      }
      old.gap = true;
      old.sequence++;
      await save(tx, resource, old);
      await refresh?.(tx, resource);
      return { old, grant, permissions };
    });
    if (!start) return { state: "blocked", reason: "denied" };
    if (start.receipt) return start.receipt;
    if (!start.old) return { state: "blocked", reason: "retry", retryAfterMs: start.retry };
    const { old, grant, permissions } = start;
    async function commit(next: Progress) {
      await access(async tx => {
        requireValid((await current(tx, epoch)).grant === grant && (await load(tx, resource)).sequence === old.sequence);
        await save(tx, resource, next);
        await refresh?.(tx, resource);
        next.records = (await load(tx, resource)).records;
        signal.throwIfAborted();
      });
    }
    try {
      const { inventory } = input;
      exact(input, "scope", "epoch", "resource", "pages", "advice", ...(inventory ? ["inventory"] : []));
      let source = transcript(input, subject);
      let checkpoint = old.rebuild ? undefined : old.checkpoint;
      if (inventory) {
        exact(inventory, "horizon", "start", "history");
        requireValid(!checkpoint && Array.isArray(inventory.history) &&
          input.pages.length + inventory.history.length <= 64);
      }
      let inventoryThrough: string | undefined;
      const tokens = new Set<string>();
      const staged: Observation[] = [];
      let page: string | undefined;
      for (;;) {
        signal.throwIfAborted();
        const auth = await authorize(request, checkpoint ?? null, permissions, grant);
        if (auth.state === "blocked") return { state: "blocked", reason: auth.reason === "revoked" ? "denied" : auth.reason };
        const result = await source.read({ enrollment: subject, generation: scope.generation, resource,
          limit: source.limit, deadlineMs: request.deadlineMs, ...(checkpoint && { checkpoint }), ...(page && { page }) }, signal);
        if (result.state === "blocked") {
          if (result.reason === "denied") await deny(grant);
          if (result.reason === "reset") await commit({ ...old, rebuild: true });
          if (result.retryAfterMs) await commit({ ...old, retry: Date.now() + result.retryAfterMs });
          return result;
        }
        staged.push(...result.items);
        if (result.state === "more") {
          page = result.nextPage;
          requireValid(!tokens.has(page) && page !== checkpoint);
          tokens.add(page);
          continue;
        }
        if (!checkpoint) {
          if (!inventory || inventory.horizon !== "full" || result.checkpoint !== inventory.start) {
            return { state: "blocked", reason: "invalid" };
          }
          requireValid(staged.every(item => item.observed <= result.through));
          inventoryThrough = result.through;
          checkpoint = inventory.start;
          source = transcript({ ...input, pages: inventory.history }, subject);
          page = undefined;
          tokens.clear();
          continue;
        }
        requireValid(!inventoryThrough || inventoryThrough <= result.through);
        const records = reconcile(subject, old, staged, input, result.through);
        if (!await confirm()) return { state: "blocked", reason: "retry" };
        const next = { digest, sequence: old.sequence, gap: false, records, checkpoint: result.checkpoint, through: result.through };
        await commit(next);
        return { state: "complete", checkpoint: result.checkpoint, through: result.through, count: count(next.records) };
      }
    } catch (error) {
      return { state: "blocked", reason: signal.aborted || (error instanceof Error && error.name === "AbortError") ? "retry" : "invalid" };
    }
  }

  async function project(epoch: number) {
    return access(async tx => {
      const { permissions } = await current(tx, epoch);
      const coverage: Coverage[] = [];
      const items: ViewerItem[] = [];
      const agenda: AgendaEntry[] = [];
      const resources: Resource[] = [];
      if (permissions.gmail) resources.push("mailbox");
      if (permissions.calendar) resources.push(permissions.calendar);
      for (const resource of resources) {
        const { gap, records, through } = await load(tx, resource);
        coverage.push({ resource, gap, count: count(records), through: through ?? null });
        if (gap) continue;
        const opaque = (purpose: string, id: string) => fingerprint(Buffer.from(subject), resource + purpose, id);
        for (const { item, version, advice } of records) {
          if (item.change === "delete") continue;
          const reference = opaque("id", item.id);
          const event = item.kind === "occurrence" ? item.payload : undefined;
          const timing = event && { allDay: event.allDay, timeZone: event.timeZone,
            ...(event.series && { series: opaque("series", event.series) }) };
          if (event && timing) agenda.push({ reference, title: event.title, start: event.start, end: event.end, ...timing });
          if (!advice) continue;
          const mail = item.kind === "message" ? item.payload : undefined;
          items.push({ id: opaque("viewer-" + epoch, item.id), revision: version, text: mail?.excerpt ?? event?.title ?? "", note: advice.note,
            ...(advice.title && { title: advice.title }), provenance: {
              resource, reference, ...timing, observed: item.observed, revision: item.revision,
              ...(event?.original && event.original !== event.start && { original: event.original }),
              ...(mail && { thread: opaque("thread", mail.thread) }), ...(mail?.received && { received: mail.received }),
              ...(item.payload.start && { start: item.payload.start, end: item.payload.end! }),
            } });
        }
      }
      return { coverage, items, agenda: agenda.sort((a,b) => a.start.localeCompare(b.start) || a.reference.localeCompare(b.reference)) };
    });
  }
  return { sync, project };
}

// Advice is optional. Silence requires inspecting the complete inventory, including unannotated replies.
export async function reviewMailbox(tx: Transaction, slot: string, epoch: number) {
  const [binding] = await tx.all<{ epoch: number }>(`SELECT epoch FROM google_access
    WHERE singleton=1 AND subject=? AND gmail=1 AND revoked=0 AND epoch<=?`, [slot, epoch]);
  if (!binding) return;
  const mail = await load(tx, "mailbox");
  return { grant: binding.epoch, sequence: mail.sequence, through: mail.through, status: mailboxStatus(slot, mail, true) };
}

function mailboxStatus(slot: string, { gap, through, records }: Progress, requireAdvice: boolean) {
  const latest = new Map<string, { received: string; id: string | null }>();
  const anchors = new Map<string, { revision: string; thread: string; id: string }>();
  const incomplete = new Map<string, string | null>();
  const deleted = new Map<string, string>();
  for (const { item, advice, deletedThread } of records) {
    if (item.kind !== "message") continue;
    if (item.change === "delete") {
      const thread = deletedThread ?? "";
      if (item.observed > (deleted.get(thread) ?? "")) deleted.set(thread, item.observed);
      continue;
    }
    const { thread, received } = item.payload;
    if (!requireAdvice || (advice && received)) anchors.set(fingerprint(Buffer.from(slot), "mailboxid", item.id),
      { revision: item.revision, thread, id: item.id });
    if (!received) {
      incomplete.set(thread, incomplete.has(thread) ? null : item.id);
      continue;
    }
    const last = latest.get(thread);
    if (!last || received > last.received) latest.set(thread, { received, id: item.id });
    else if (received === last.received) last.id = null;
  }
  function status(reference: string, revision: string) {
    if (gap || !through) return "waiting";
    const anchor = anchors.get(reference);
    if (!anchor || anchor.revision !== revision) return "lost";
    const last = latest.get(anchor.thread);
    const removed = deleted.get(deletedThreadKey(slot, anchor.thread));
    if (!last) return incomplete.get(anchor.thread) === anchor.id && !removed && !deleted.has("") ? "current" : "waiting";
    if (last.id !== anchor.id) return "answered";
    if (incomplete.has(anchor.thread) || (deleted.get("") ?? "") >= last.received ||
      (removed ?? "") >= last.received) return "waiting";
    return "current";
  }
  return status;
}

export async function reviewObservations(tx: Transaction, slot: string, epoch: number, calendar: "primary" | "family") {
  const [binding] = await tx.all<{ epoch: number }>(`SELECT epoch FROM google_access WHERE singleton=1
    AND subject=? AND gmail=1 AND calendar=? AND revoked=0 AND epoch<=?`, [slot, calendar, epoch]);
  if (!binding) return;
  const mail = await load(tx, "mailbox");
  const agenda = await load(tx, calendar);
  const messages = new Map(mail.records.map(row => [row.item.id, row.item]));
  const events = new Map(agenda.records.map(row => [row.item.id, row.item]));
  const threads = mailboxStatus(slot, mail, false);
  function message(id: string) {
    const item = messages.get(id);
    if (item?.kind !== "message" || item.change !== "upsert") return;
    const status = threads(fingerprint(Buffer.from(slot), "mailboxid", id), item.revision);
    return { ...item, status };
  }
  return { message, event: (id: string) => events.get(id), grant: binding.epoch,
    sequences: [mail.sequence, agenda.sequence],
    through: [mail, agenda].map(batch => batch.gap ? undefined : batch.through) };
}
