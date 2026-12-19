import { coverageLifetime } from "./google-batch.ts";
import { reviews } from "./reviews.ts";
import type { ReviewClock } from "./review-clock.ts";
import { advisorySession } from "./memory/advisory.ts";
import { fingerprint, identity } from "./memory/keys.ts";
import { lifecycle, recover, registerLifecycle, type Lease, type Source } from "./lifecycle.ts";
import { records, type RecordInput, type RecordResult } from "./memory/records.ts";
import type { Enrollment } from "./memory/contract.ts";
import { importDeletion } from "./memory/deletion.ts";
import { openMemory, registerMemory } from "./memory/store.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { withTransaction, type Transaction } from "../../core/storage/transactions.ts";
import { investigate } from "../investigate.ts";
import { protocol, validateChange, type Advice, type ViewerItem, type SyntheticChange, type WorkerHealth } from "./protocol.ts";

async function schema(tx: Transaction) {
  await tx.run(`CREATE TABLE changes (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, text TEXT NOT NULL, proposal TEXT, note TEXT, completed INTEGER,
    status TEXT NOT NULL CHECK(status IN ('pending','blocked','ready'))
  )`);
  await tx.run("CREATE INDEX work_status ON changes(status)");
}

async function advise({ id, text, proposal }: SyntheticChange) {
  if (proposal === null) return null;
  const result = await investigate({ now: new Date().toISOString(), trigger: { id, text }, sources: {} }, async () => ({
    status: 200, contentType: "application/json",
    text: JSON.stringify({
      object: "response", model: "qwen4-pi", status: "completed", store: false,
      output: [{ type: "function_call", status: "completed", call_id: "synthetic", name: "finish",
        arguments: JSON.stringify({ outcome: "suggest", note: proposal, evidence: [id], channel: "inbox" }) }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, output_tokens_details: { reasoning_tokens: 0 } },
    }),
  }));
  return result.decision.note;
}

function registry(key: Buffer, create: boolean, enrolled: boolean) {
  return { path: process.cwd() + "/advice.db", key, create, migrations: enrolled ? [schema, registerMemory, registerLifecycle] : [schema] };
}

export async function importEnrollments(key: Buffer, enrollments: readonly Enrollment[]) {
  const store = registry(key, false, true);
  await withTransaction(store, async tx => {
    await importDeletion(tx, key);
    await recover(tx, process.cwd());
    const existing = enrollments.filter(entry => !entry.create);
    await openMemory(tx, process.cwd(), key, false, existing, Date.now, false, false, store);
  });
}

export async function openRuntime(key: Buffer, create: boolean, enrollments: readonly Enrollment[] = [], syntheticGoogle = false,
  onLoss?: (source: Source) => void, clock?: ReviewClock, erased?: (scope: Source["scope"]) => void) {
  if (syntheticGoogle && enrollments.length !== 1) throw Error("Invalid reader enrollment");
  const store = registry(key, create, !!enrollments.length);
  const health: WorkerHealth = { protocol, epoch: randomUUID(), coverage: "synthetic", mode: "ready", lastSuccess: null };
  const { last, memory } = await withTransaction(store, async tx => {
    const [last] = await tx.all<{ time: number | null }>("SELECT MAX(completed) AS time FROM changes");
    if (enrollments.length) await recover(tx, process.cwd());
    if (syntheticGoogle) {
      const slot = fingerprint(key, "scope", identity(enrollments[0]!.scope));
      await tx.run("CREATE TABLE IF NOT EXISTS grant_epochs(slot TEXT PRIMARY KEY, epoch INTEGER NOT NULL)");
      const other = await tx.all(`SELECT 1 FROM grant_epochs JOIN enrollments USING(slot)
        WHERE slot<>? AND state IN ('active','paused') LIMIT 1`, [slot]);
      if (other.length) throw Error("Another Google enrollment is active");
    }
    const memory = await openMemory(tx, process.cwd(), key, create, enrollments, clock?.now ?? Date.now,
      syntheticGoogle, syntheticGoogle && clock ? "reminders" : !!clock, store);
    for (const entry of enrollments) {
      const reader = memory.google(entry.scope);
      if (!reader) continue;
      const slot = fingerprint(key, "scope", identity(entry.scope));
      if (!syntheticGoogle) {
        const markers = await tx.all("SELECT 1 FROM sqlite_schema WHERE name='grant_epochs'");
        if (!markers.length || !(await tx.all("SELECT 1 FROM grant_epochs WHERE slot=?", [slot])).length) continue;
      }
      const [row] = await tx.all<{epoch: number}>("SELECT epoch FROM enrollments WHERE slot=?", [slot]);
      await tx.run("INSERT OR IGNORE INTO grant_epochs VALUES(?,0)", [slot]);
      const [marker] = await tx.all<{epoch: number}>("SELECT epoch FROM grant_epochs WHERE slot=?", [slot]);
      await reader.permissions(row!.epoch, marker!.epoch);
      if (!syntheticGoogle) {
        await reader.invalidate();
        await tx.run("UPDATE enrollments SET epoch=epoch+1 WHERE slot=?", [slot]);
      }
    }
    return { last, memory };
  });
  store.create = false;
  health.lastSuccess = last?.time ?? null;

  async function tick(change?: SyntheticChange) {
    if (change) {
      validateChange(change);
      const accepted = await withTransaction(store, tx => record(tx, change));
      if (accepted === "conflict") return null;
      if (accepted === "retry") return health;
    }
    health.mode = "working";
    if (change?.delayMs) await delay(change.delayMs);
    for (;;) {
      const pending = await withTransaction(store, tx => tx.all<SyntheticChange>(
        "SELECT id,revision,text,proposal FROM changes WHERE status='pending' LIMIT 16"));
      if (!pending.length) break;
      for (const row of pending) {
        const note = await advise(row).catch(() => null);
        const now = note ? Date.now() : null;
        await withTransaction(store, tx => tx.run(
          "UPDATE changes SET note=?, completed=COALESCE(?,completed), status=? WHERE id=? AND revision=?",
          [note, now, note ? "ready" : "blocked", row.id, row.revision]));
        if (now !== null) health.lastSuccess = now;
      }
    }
    const blocked = await withTransaction(store, tx => tx.all("SELECT 1 FROM changes WHERE status='blocked' LIMIT 1"));
    health.mode = blocked.length ? "blocked" : "ready";
    return health;
  }
  await tick();
  const service = lifecycle(store, process.cwd(), enrollments, memory, syntheticGoogle ? memory.google(enrollments[0]!.scope) : undefined, onLoss);
  const session = advisorySession(service.sources, memory.advisory, erased);
  const checks = reviews(memory, service.sources, clock, syntheticGoogle, session.afterForget);
  await checks.wake();
  async function manage(lease: Lease, input: RecordInput, confirm: () => Promise<boolean>): Promise<RecordResult> {
    try {
      const source = (await service.sources()).find(row => identity(row.scope) === identity(lease.scope));
      if (source?.state !== "active" || source.epoch !== lease.epoch) return { kind: "conflict" };
      const result = await memory.withRecords(source.scope, async ctx => {
        ctx.source = source;
        const change = await records(ctx, lease, input);
        // The worker still owns the rollback point while the viewer rechecks the confirmation.
        if (change.kind === "receipt" && (input.op !== "confirm" || !await confirm())) throw Error("Approval expired");
        return change;
      });
      if (result.kind === "receipt" && (result.action === "forget" || result.action === "clear")) {
        session.afterForget(source.scope);
      }
      return result;
    } catch { return { kind: "blocked" }; }
  }
  async function read() {
    const follow = await checks.read();
    const projection = await service.project();
    const samples = await withTransaction(store, tx => tx.all<ViewerItem>(
      "SELECT id,revision,text,note FROM changes WHERE status='ready' ORDER BY id"));
    const views = await session.list();
    const expires = Math.min(...views.flatMap(view => view.evidence?.map(row => row.expiresAt ?? Infinity) ?? []));
    const remaining = expires - (clock?.now() ?? Date.now());
    if (remaining <= 0) throw Error("Advisory expired during review");
    const extra = { ...(views.length && { advisories: views }),
      ...(Number.isFinite(expires) && { advisoriesValidFor: remaining }),
      ...(follow.notices.length && { notices: follow.notices }),
      ...(follow.digest && { digest: follow.digest }),
      ...(follow.history.length && { history: follow.history }),
      ...(follow.schedules.length && { reviews: follow.schedules }) };
    const items: ViewerItem[] = [...follow.items, ...follow.decisions, ...samples];
    const progress = { ...health };
    for (const review of follow.schedules) {
      if (review.state !== "active") continue;
      if (review.nextAt !== null && review.nextAt <= clock!.now()) progress.mode = "blocked";
      if (review.waiting || review.lastAt === null || review.lastAt > clock!.now()) progress.mode = "blocked";
      else progress.lastSuccess = Math.max(progress.lastSuccess ?? 0, review.lastAt);
    }
    if (checks.overdue()) progress.mode = "blocked";
    if (!projection?.coverage.length) return { health: progress, items, ...extra };
    const now = clock?.now();
    const coverage = projection.coverage.map(row => {
      if (now === undefined || row.gap) return row;
      const stamp = row.through ? Date.parse(row.through) : NaN;
      return { ...row, gap: !(stamp <= now && now < stamp + coverageLifetime) };
    });
    const missing = new Set(coverage.filter(row => row.gap).map(row => row.resource));
    if (missing.size) progress.mode = "blocked";
    const direct = projection.items.filter(item => !item.provenance || !missing.has(item.provenance.resource));
    const agenda = missing.has("primary") || missing.has("family") ? [] : projection.agenda;
    return { ...extra, health: progress, items: [...items, ...direct], coverage, agenda };
  }
  async function inbox(): Promise<Advice[]> {
    return (await read()).items.map(({ id, note, provenance, title }) => ({
      id, note, ...(provenance && { provenance }), ...(title && { title }),
    }));
  }
  return { health, checks, adjustReview: checks.adjust, suggest: session.suggest, clarify: session.clarify, review: session.review,
    discuss: session.discuss, ...service, tick, read, inbox, manage };
}

async function record(tx: Transaction, { id, revision, text, proposal }: SyntheticChange) {
  const [current] = await tx.all<SyntheticChange>("SELECT revision,text,proposal FROM changes WHERE id=?", [id]);
  if (current && revision <= current.revision) {
    return revision === current.revision && text === current.text && proposal === current.proposal ? "retry" : "conflict";
  }
  await tx.run(`INSERT INTO changes(id,revision,text,proposal,status) VALUES (?,?,?,?,'pending')
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, text=excluded.text, proposal=excluded.proposal,
    note=NULL, status='pending'`, [id, revision, text, proposal]);
  return "accepted";
}
