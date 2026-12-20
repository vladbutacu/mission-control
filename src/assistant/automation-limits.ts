import { createHash } from "node:crypto";
import type { Transaction } from "../core/storage/transactions.ts";
import type { Pause, Recovery, Wake, Watch } from "./automation-watch.ts";

export const quota = 12;
const windowMs = 60000;

interface Limits {
  pause: Pause | null;
  version: number;
  attempts: number;
  failures: number;
  coalesced: number;
  recoveries: number;
  lastRecovery: Pause | null;
  windowStart: number;
  used: number;
  active: { token: number; expires: number }[];
}

export async function limitSchema(tx: Transaction) {
  await tx.run("CREATE TABLE private_limits (authorization TEXT PRIMARY KEY, state TEXT NOT NULL)");
}

export async function limits(tx: Transaction, auth: string): Promise<Limits> {
  const [row] = await tx.all<{ state: string }>("SELECT state FROM private_limits WHERE authorization = ?", [auth]);
  return row ? JSON.parse(row.state) : {
    pause: null, version: 0, attempts: 0, failures: 0, coalesced: 0,
    recoveries: 0, lastRecovery: null, windowStart: 0, used: 0, active: [],
  };
}

async function save(tx: Transaction, auth: string, state: Limits) {
  state.version++;
  await tx.run(`INSERT INTO private_limits VALUES (?, ?)
    ON CONFLICT(authorization) DO UPDATE SET state = excluded.state`, [auth, JSON.stringify(state)]);
}

export function invalidFrequency(watch: Watch) {
  return watch.trigger.kind === "interval" &&
    (!Number.isSafeInteger(watch.trigger.intervalMs) || watch.trigger.intervalMs < 300000);
}

export async function rejectFrequency(tx: Transaction, auth: string) {
  const state = await limits(tx, auth);
  if (!state.pause) {
    state.pause = "frequency";
    await save(tx, auth, state);
  }
}

function violation(watch: Watch, wake: Wake): Pause | null {
  const { chain = [], fanout = 1 } = wake;
  if (!Array.isArray(chain) || chain.length >= 4 || !Number.isSafeInteger(fanout) || fanout < 1 || fanout > 4) return "fanout";
  if (chain.includes(watch.id) || new Set(chain).size !== chain.length) return "cycle";
  return null;
}

export async function admit(tx: Transaction, auth: string, watch: Watch, wake: Wake, now: number, exhausted: boolean) {
  const state = await limits(tx, auth);
  if (state.pause) return;
  state.active = state.active.filter(slot => slot.expires > now);
  if (now >= state.windowStart + windowMs) {
    state.windowStart = now;
    state.used = 0;
  }
  state.pause = violation(watch, wake) ?? (exhausted ? "attempts" : state.used >= quota ? "quota" : state.active.length >= 4 ? "fanout" : null);
  if (state.pause) {
    await save(tx, auth, state);
    return;
  }
  state.used++;
  const token = ++state.attempts;
  state.active.push({ token, expires: now + 30000 });
  await save(tx, auth, state);
  return token;
}

export async function allowed(tx: Transaction, auth: string, token: number, now: number) {
  const state = await limits(tx, auth);
  return !state.pause && state.active.some(slot => slot.token === token && slot.expires > now);
}

export type Result = "transient" | "denied" | "attempts" | "ignored" | "committed" | "coalesced";

export async function finish(tx: Transaction, auth: string, token: number, now: number, result: Result) {
  const state = await limits(tx, auth);
  const slot = state.active.find(item => item.token === token);
  if (!slot) return;
  state.active = state.active.filter(item => item !== slot);
  if (slot.expires > now) {
    if (result === "denied" || result === "attempts") state.pause = result;
    if (result === "transient" && ++state.failures >= 3) state.pause ??= "transient";
    if (result === "committed" || result === "coalesced") state.failures = 0;
    if (result === "coalesced") state.coalesced++;
  }
  await save(tx, auth, state);
}

export function authorizationDigest(auth: string) {
  return createHash("sha256").update(auth).digest("hex");
}

export async function recover(tx: Transaction, auth: string, watch: Watch, expected: Recovery, now: number) {
  const state = await limits(tx, watch.budget ?? auth);
  if (authorizationDigest(auth) !== expected.authorizationDigest || state.active.some(slot => slot.expires > now) ||
      !state.pause || state.pause !== expected.pause || state.version !== expected.version ||
      watch.revision !== expected.revision || watch.authority !== expected.authority || now >= watch.expiresAt ||
      (state.pause === "quota" && now < state.windowStart + windowMs) || invalidFrequency(watch)) return false;
  state.lastRecovery = state.pause;
  state.recoveries++;
  state.pause = null;
  state.failures = 0;
  state.active = [];
  await save(tx, watch.budget ?? auth, state);
  return true;
}
