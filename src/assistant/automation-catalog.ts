import type { Transaction } from "../core/storage/transactions.ts";
import type { Watch } from "./automation-watch.ts";

interface Action {
  trigger: Watch["trigger"]["kind"];
  action: string;
  grant: string;
  condition: string;
}
export interface Catalog {
  version: number;
  actions: Action[];
}

const triggers: Action["trigger"][] = ["change", "interval", "local"];
const original = { action: "private.inbox", grant: "engineering.review-status", condition: "awaiting_review" };
export const baseCatalog: Catalog = { version: 1, actions: triggers.map(trigger => ({ trigger, ...original })) };
for (const action of baseCatalog.actions) Object.freeze(action);
Object.freeze(baseCatalog.actions);
Object.freeze(baseCatalog);

export function validateCatalog(value: Catalog) {
  if (!Number.isSafeInteger(value.version) || value.version < 1 || Object.keys(value).length !== 2 ||
      !Array.isArray(value.actions) || value.actions.length > triggers.length ||
      new Set(value.actions.map(a => a.trigger)).size !== value.actions.length ||
      value.actions.some(a => !triggers.includes(a.trigger) || Object.keys(a).length !== 4 ||
        [a.action, a.grant, a.condition].some(v => typeof v !== "string" || !v.trim()))) {
    throw Error("Invalid watch catalog");
  }
  return value;
}

export function incompatible(catalog: Catalog, watch: Watch) {
  const match = catalog.actions.find(a => a.trigger === watch.trigger?.kind);
  if (match?.action !== original.action) return "Inbox reminders are unavailable. Restore the previous version to resume checks.";
  if (match.grant !== original.grant) return "Inbox reminder permissions changed. Restore the previous version or review access.";
  if (match.condition !== original.condition) return "The Inbox reminder condition changed. Restore the previous version or review the filter.";
}

export async function catalogSchema(tx: Transaction) {
  await tx.run("CREATE TABLE private_catalog(epoch INTEGER PRIMARY KEY, manifest TEXT NOT NULL, snapshot TEXT NOT NULL)");
  await tx.run("INSERT INTO private_catalog VALUES (0, ?, ?)",
    [JSON.stringify(baseCatalog), JSON.stringify({ rollback: null, outcomes: [] })]);
}

export interface Outcome {
  owner: string | null;
  id: string | null;
  revision: number | null;
  manualPause?: boolean;
  pausedThrough?: number;
  reason?: string;
  paused: boolean;
  nextRun: number | null;
  dryRun?: string;
}
interface Snapshot {
  rollback: number | null;
  outcomes: Outcome[];
}
export async function catalogAt(tx: Transaction, epoch?: number) {
  const [row] = await tx.all<{ epoch: number; manifest: string; snapshot: string }>(
    "SELECT * FROM private_catalog " + (epoch === undefined ? "ORDER BY epoch DESC LIMIT 1" : "WHERE epoch = ?"),
    epoch === undefined ? [] : [epoch]);
  if (!row) throw Error("Missing catalog");
  const { rollback, outcomes }: Snapshot = JSON.parse(row.snapshot);
  return { epoch: row.epoch, catalog: validateCatalog(JSON.parse(row.manifest)), rollback, outcomes };
}

export async function catalogStatus(tx: Transaction, watch: Watch) {
  const { epoch, catalog, outcomes } = await catalogAt(tx);
  if (!epoch) return { epoch, reason: undefined, manualPause: false };
  const prior = outcomes.find(o => o.owner === watch.owner && o.id === watch.id);
  const entry = prior?.revision === null || prior?.revision === watch.revision ? prior : undefined;
  const manualPause = prior?.pausedThrough !== undefined && watch.revision <= prior.pausedThrough;
  return { epoch, manualPause: manualPause || !!entry?.manualPause, reason: entry?.reason ?? incompatible(catalog, watch) };
}
