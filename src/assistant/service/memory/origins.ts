import { expireHistory } from "./history.ts";
import { coverageLifetime, type Resource } from "../google-batch.ts";
import type { Transaction } from "../../../core/storage/transactions.ts";
import { exact, integer, requireValid } from "../../../memory/engine.ts";
import { load, resetLegacyBatches, save } from "../google-sync.ts";
import type { Origin, Write } from "./contract.ts";
import { fingerprint } from "./keys.ts";
import { currentOrigin } from "./read.ts";
import { cleanDecisions, registerCopies } from "./source-copies.ts";

export function originKey(key: Buffer, { resource, id, revision }: Origin) {
  return fingerprint(key, "origin", JSON.stringify([resource, id, revision]));
}

export function promiseKey(key: Buffer, reference: string, revision: string) {
  return fingerprint(key, "promise-origin", JSON.stringify([reference, revision]));
}

export async function initializeOrigins(tx: Transaction) {
  if (!(await tx.all("SELECT 1 FROM sqlite_schema WHERE name='deletion_seal'")).length) {
    await tx.run(`CREATE TABLE IF NOT EXISTS origin_history(token TEXT PRIMARY KEY, promise TEXT NOT NULL,
      resource TEXT NOT NULL, expires INTEGER NOT NULL, suppressed INTEGER NOT NULL, active INTEGER NOT NULL, gap INTEGER NOT NULL,
      covered INTEGER NOT NULL, validUntil INTEGER NOT NULL)`);
    await tx.run("CREATE INDEX IF NOT EXISTS origin_expiry ON origin_history(active,expires)");
    await tx.run(`CREATE TABLE IF NOT EXISTS origin_links(revision INTEGER REFERENCES evidence,
      token TEXT REFERENCES origin_history, lineage TEXT NOT NULL, PRIMARY KEY(revision,token))`);
    await tx.run("CREATE INDEX origin_lineage ON origin_links(lineage,token)");
    await registerCopies(tx);
    // Legacy batches have no trusted ingestion time.
    if ((await tx.all("SELECT 1 FROM sqlite_schema WHERE name='google_batches'")).length) await resetLegacyBatches(tx);
  }
  await tx.all("SELECT token,promise,resource,expires,suppressed,active,gap,covered,validUntil FROM origin_history LIMIT 0");
  await tx.all("SELECT token,revision,lineage FROM origin_links LIMIT 0");
  await tx.all("SELECT token,revision FROM review_origins LIMIT 0");
  await tx.all("SELECT id,revision,token FROM decision_origins LIMIT 0");
}

export async function validateOrigins(tx: Transaction, key: Buffer, command: Write, now: number) {
  const { origins, event } = command;
  if (!Object.hasOwn(command, "origins")) return [];
  requireValid(event.assertion.kind === "fact" && Array.isArray(origins) && origins.length > 0 && origins.length <= 64);
  const tokens = new Set<string>();
  const batches = new Map<Resource, Awaited<ReturnType<typeof load>>>();
  for (const origin of origins!) {
    exact(origin, "resource", "id", "revision");
    const { resource, id, revision } = origin;
    requireValid(["mailbox", "primary", "family"].includes(resource) &&
      [id, revision].every(value => typeof value === "string" && /^[a-z0-9-]{1,48}$/.test(value)));
    const token = originKey(key, origin);
    requireValid(!tokens.has(token));
    const [bound] = await tx.all(`SELECT 1 FROM origin_history h, google_access a, control c
      WHERE h.token=?1 AND ${currentOrigin("?2")} AND a.subject=c.slot AND a.revoked=0
        AND ((h.resource='mailbox' AND a.gmail=1) OR h.resource=a.calendar)`, [token, now]);
    requireValid(!!bound);
    const batch = batches.get(resource) ?? await load(tx, resource);
    batches.set(resource, batch);
    requireValid(!batch.gap && !!batch.through && batch.records.some(({ item }) =>
      item.change === "upsert" && item.id === id && item.revision === revision));
    tokens.add(token);
  }
  return [...tokens];
}

// A stale source can recover. Preview its temporary loss of visibility without withdrawing it.
export function losingSupport(mode: "preview" | "withdraw") {
  const kept = "h.token NOT IN (SELECT value FROM json_each(?1))";
  const current = currentOrigin("?2");
  const hidden = mode === "preview" ? `OR (MAX(${current})=1 AND MAX(${current} AND ${kept})=0)` : "";
  return `WITH RECURSIVE lost(id) AS (
    SELECT l.revision FROM origin_links l JOIN origin_history h USING(token) JOIN evidence e USING(revision)
      WHERE e.subject!='' GROUP BY l.revision
      HAVING MAX(h.active=1 AND ${kept})=0 ${hidden}
    UNION SELECT source FROM edges JOIN lost ON target=id
  )`;
}

async function withdraw(tx: Transaction) {
  await tx.run("CREATE TEMP TABLE unsupported(id INTEGER PRIMARY KEY)");
  await tx.run(`${losingSupport("withdraw")} INSERT INTO unsupported SELECT id FROM lost`, ["[]"]);
  await tx.run("DELETE FROM jobs WHERE revision IN (SELECT id FROM unsupported)");
  await tx.run("DELETE FROM review_origins WHERE revision IN (SELECT id FROM unsupported)");
  if ((await tx.all("SELECT 1 FROM sqlite_schema WHERE name='reviewed'")).length) {
    await tx.run("DELETE FROM reviewed WHERE revision IN (SELECT id FROM unsupported)");
  }
  await tx.run("DELETE FROM edges WHERE source IN (SELECT id FROM unsupported)");
  await tx.run(`UPDATE evidence SET field='withdrawn-'||revision,subject='',assertion='{}',learnedAt=0,
    starts=0,ends=NULL,expiresAt=0,expectedDueAt=NULL WHERE revision IN (SELECT id FROM unsupported)`);
  await tx.run("DROP TABLE unsupported");
}

type Binding = { slot: string; gmail: number; calendar: Resource | null; revoked: number };

async function reconcileResource(tx: Transaction, key: Buffer, now: number, binding: Binding, resource: Resource) {
  const state = await load(tx, resource);
  const allowed = !binding.revoked && (resource === "mailbox" ? binding.gmail : binding.calendar === resource);
  const rows = await tx.all<{ token: string; suppressed: number; expires: number }>(
    "SELECT token,suppressed,expires FROM origin_history WHERE resource=?", [resource]);
  const history = new Map(rows.map(row => [row.token, row]));
  const live: string[] = [];
  const previous = state.records.length;
  const fresh: string[][] = [];
  let redacted = false;
  state.records = state.records.filter(saved => {
    const { item } = saved;
    if (binding.revoked) return false;
    if (item.change === "delete") return true;
    const token = originKey(key, { resource, id: item.id, revision: item.revision });
    const row = history.get(token);
    if (row && (row.suppressed || row.expires <= now)) return false;
    // Switching calendars keeps the timing needed for a delta, never its title or advice.
    if (!allowed || (item.kind === "occurrence" && !item.payload.title)) {
      if (item.kind !== "occurrence") return false;
      if (item.payload.title || saved.advice) {
        delete saved.advice;
        item.payload.title = "";
        redacted = true;
      }
      return true;
    }
    if (!row) {
      const reference = fingerprint(Buffer.from(binding.slot), resource + "id", item.id);
      fresh.push([token, promiseKey(key, reference, item.revision)]);
    }
    live.push(token);
    return true;
  });
  if (redacted || previous !== state.records.length) {
    state.sequence++;
    await save(tx, resource, state);
  }
  const covered = state.through ? Date.parse(state.through) : 0;
  const validUntil = covered + coverageLifetime;
  if (fresh.length) await tx.run(`INSERT INTO origin_history
    SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),?,?,0,1,?,?,? FROM json_each(?)`,
  [resource, now + 720 * 3600000, Number(state.gap), covered, validUntil, JSON.stringify(fresh)]);
  await tx.run(`UPDATE origin_history SET gap=?,covered=?,validUntil=?,active=token IN (SELECT value FROM json_each(?))
    WHERE resource=?`, [Number(state.gap), covered, validUntil, JSON.stringify(live), resource]);
}

export async function refreshOrigins(tx: Transaction, key: Buffer, now: number, resource?: Resource) {
  requireValid(integer(now));
  const [binding] = await tx.all<Binding>(`SELECT slot,gmail,calendar,revoked FROM google_access,control
    WHERE subject=slot AND receivedAt<=?`, [now]);
  if (!binding) throw Error("Unavailable enrollment");
  const resources: Resource[] = resource ? [resource] : ["mailbox", "primary", "family"];
  for (const id of resources) await reconcileResource(tx, key, now, binding, id);
  await withdraw(tx);
  await cleanDecisions(tx, now);
}

export async function maintainOrigins(tx: Transaction, key: Buffer, now: number) {
  await expireHistory(tx, now);
  const earliest = async () => (await tx.all<{ at: number | null }>(
    `SELECT MIN(at) AS at FROM (
      SELECT MIN(expires) AS at FROM origin_history WHERE active=1 UNION ALL
      SELECT MIN(expires) FROM decision_origins JOIN origin_history USING(token))`))[0]!.at;
  let at = await earliest();
  if (at !== null && at <= now) {
    await refreshOrigins(tx, key, now);
    at = await earliest();
  }
  const [next] = await tx.all<{ at: number | null }>(
    "SELECT MIN(validUntil) AS at FROM origin_history WHERE active=1 AND gap=0 AND validUntil>?", [now]);
  return Math.min(at ?? Infinity, next!.at ?? Infinity);
}

export async function suppressOrigins(tx: Transaction, target: number) {
  // A related reminder can mention a second source that the user never selected.
  await tx.run(`UPDATE origin_history SET suppressed=1 WHERE token IN (${suppressedTokens})`, [target]);
}

export const suppressedTokens = `SELECT token FROM origin_links WHERE lineage IN (
      SELECT lineage FROM origin_links JOIN removed ON revision=id)
    UNION SELECT token FROM review_origins JOIN evidence USING(revision)
      WHERE field=(SELECT field FROM evidence WHERE revision=?)`;

export async function eraseOrigins(tx: Transaction, key: Buffer) {
  const [control] = await tx.all<{ receivedAt: number }>("SELECT receivedAt FROM control");
  if ((await tx.all("SELECT 1 FROM origin_history WHERE suppressed=1 AND active=1 LIMIT 1")).length) {
    await refreshOrigins(tx, key, control!.receivedAt);
  } else await cleanDecisions(tx, control!.receivedAt);
}
