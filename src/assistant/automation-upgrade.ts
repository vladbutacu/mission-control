import { nextOccurrence } from "../core/time/recurrence.ts";
import type { Transaction } from "../core/storage/transactions.ts";
import { catalogAt, incompatible, validateCatalog, type Catalog, type Outcome } from "./automation-catalog.ts";
import { authorization, migrationReceipts, ledger } from "./automation-ledger.ts";
import { invalidFrequency, limits } from "./automation-limits.ts";
import { occurrence } from "./automation-run.ts";
import type { RunStore, Wake, Watch } from "./automation-watch.ts";

interface Rule {
  watch: Watch;
  paused: boolean;
  wake: Wake;
}

function valid(w: Watch) {
  return [w.id, w.owner, w.authority, w.target, w.project, w.workflowDigest, w.budget ?? w.id]
    .every(value => typeof value === "string" && value.trim()) &&
    [w.generation, w.expiresAt, w.revision].every(value => Number.isSafeInteger(value) && value >= 0) &&
    (w.trigger?.kind === "change" ? w.nextRun === null : Number.isSafeInteger(w.nextRun)) &&
    !!w.trigger && !invalidFrequency(w);
}

function consistent(watch: Watch, receipts: Awaited<ReturnType<typeof migrationReceipts>>) {
  let cursor = watch.nextRun;
  let revision = -1;
  for (const receipt of receipts) {
    if (!Number.isSafeInteger(receipt.revision) || receipt.revision < revision ||
        !["waiting", "clear"].includes(receipt.outcome) || !Number.isSafeInteger(receipt.epoch) ||
        receipt.epoch < 1) return false;
    revision = receipt.revision;
    if (watch.trigger.kind === "change") {
      if (receipt.nextRun !== null || receipt.occurrence !== "change:" + revision) return false;
    } else {
      const delivered = Number(receipt.occurrence.slice(6));
      if (cursor === null || !Number.isSafeInteger(delivered) || delivered < cursor ||
          receipt.occurrence !== "clock:" + delivered) return false;
      const due = occurrence(watch, { kind: "clock" }, cursor, delivered);
      if (due?.id !== receipt.occurrence || due.nextRun !== receipt.nextRun) return false;
      cursor = receipt.nextRun;
    }
  }
  return true;
}

async function assessRule(tx: Transaction, rule: Rule, now: number): Promise<Outcome> {
  const { watch, wake, paused } = rule;
  const { owner, id, revision } = watch;
  const result: Outcome = { owner, id, revision, paused, nextRun: watch.nextRun };
  const reject = (reason: string) => ({ ...result, paused: true, reason });
  const invalid = "Inbox reminder settings are invalid. Review the timing and access.";
  if (!valid(watch) || typeof paused !== "boolean") return reject(invalid);
  if (watch.expiresAt <= now) return reject("Inbox reminder access expired. Renew access.");
  const receipts = await migrationReceipts(tx, watch);
  result.paused ||= !!(await limits(tx, watch.budget ?? authorization(watch))).pause;
  try {
    if (watch.original !== undefined && (watch.trigger.kind !== "local" ||
        !Number.isSafeInteger(watch.original))) return reject(invalid);
    if (watch.trigger.kind !== "change" && watch.nextRun !== null) {
      nextOccurrence(watch.trigger, watch.original ?? watch.nextRun);
    }
    if (!consistent(watch, receipts)) {
      return reject("Inbox reminder history is inconsistent. Review the delivery receipts.");
    }
    result.nextRun = receipts.at(-1)?.nextRun ?? watch.nextRun;
    if (watch.trigger.kind === "change" ? wake.kind !== "change" : wake.kind !== "clock") return reject(invalid);
    const due = occurrence(watch, wake, result.nextRun, now);
    if (!due && wake.kind === "change") return reject(invalid);
    result.dryRun = due && receipts.some(r => r.occurrence === due.id) ? "duplicate" : due?.id ?? "not due";
  } catch {
    return reject(invalid);
  }
  result.manualPause = paused;
  return result;
}

export async function activateCatalog(tx: Transaction, expectedEpoch: number, input: Catalog | "rollback",
  entries: Rule[], clock: () => number) {
  const rules = structuredClone(entries);
  const candidate = input === "rollback" ? input : validateCatalog(structuredClone(input));
  const current = await catalogAt(tx);
  if (expectedEpoch !== current.epoch) throw Error("Stale catalog");
  let rollback: number | null = current.epoch;
  let target: Catalog;
  if (candidate === "rollback") {
    if (current.rollback === null) throw Error("No earlier catalog");
    const prior = await catalogAt(tx, current.rollback);
    target = prior.catalog;
    rollback = prior.rollback;
  } else {
    if (candidate.version <= current.catalog.version) throw Error("Invalid catalog version");
    target = candidate;
  }
  const outcomes: Outcome[] = [];
  const now = clock();
  const ids = new Set<string>();
  for (const rule of rules) {
    const watch = rule?.watch;
    const owner = typeof watch?.owner === "string" && watch.owner.trim() ? watch.owner : null;
    const id = typeof watch?.id === "string" && watch.id.trim() ? watch.id : null;
    const revision = Number.isSafeInteger(watch?.revision) && watch.revision >= 0 ? watch.revision : null;
    const key = JSON.stringify([owner, id]);
    if (owner && id) {
      if (ids.has(key)) throw Error("Duplicate watch");
      ids.add(key);
    }
    const previous = owner && id ? current.outcomes.find(o => o.owner === owner && o.id === id) : undefined;
    const retained = previous?.pausedThrough;
    if (!owner || !id || revision === null) {
      outcomes.push({ owner, id, revision, paused: true, nextRun: null,
        ...(retained === undefined ? {} : { pausedThrough: retained }),
        reason: "Inbox reminder identity is missing. Review the saved rule." });
      continue;
    }
    const outcome = await assessRule(tx, rule, now);
    // A damaged record cannot advance or erase the last confirmed pause.
    if (retained !== undefined) {
      outcome.pausedThrough = retained;
      if (revision <= retained) outcome.manualPause = outcome.paused = true;
    }
    if (outcome.manualPause) outcome.pausedThrough = Math.max(revision, retained ?? revision);
    const unsupported = incompatible(target, watch);
    if (!outcome.reason && unsupported) {
      outcome.reason = unsupported;
      outcome.paused = true;
    }
    outcomes.push(outcome);
  }
  for (const prior of current.outcomes) {
    if (prior.owner && prior.id && !ids.has(JSON.stringify([prior.owner, prior.id]))) {
      outcomes.push({ ...prior, paused: true, reason: "Inbox reminder missing. Review the saved rule." });
    }
  }
  const epoch = current.epoch + 1;
  await tx.run("INSERT INTO private_catalog VALUES (?, ?, ?)",
    [epoch, JSON.stringify(target), JSON.stringify({ rollback, outcomes, rules })]);
  return { epoch, source: current.catalog, target, rollback, outcomes };
}

export function switchCatalog(store: RunStore, expectedEpoch: number, input: Catalog | "rollback",
  entries: Rule[], clock: () => number) {
  const [target, rules] = structuredClone([input, entries] as const);
  return ledger(store)(tx => activateCatalog(tx, expectedEpoch, target, rules, clock));
}
