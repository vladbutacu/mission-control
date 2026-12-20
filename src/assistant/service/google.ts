import { createHash } from "node:crypto";
import { exact, integer, requireValid } from "../../memory/engine.ts";
import type { Lease } from "./lifecycle.ts";

export type Calendar = "primary" | "family";
export type Permissions = { gmail: boolean; calendar: Calendar | null; reauthorize: boolean };
export type PermissionAction = Calendar | "gmail" | "revoke";
export type GoogleRequest = Lease & { deadlineMs: number } & (
  | { operation: "messages.list"; resource: "mailbox" }
  | { operation: "events.list"; resource: Calendar }
);
type Operation = GoogleRequest["operation"];
type Resource = GoogleRequest["resource"];
type Receipt = { operation: Operation; resource: Resource; checkpoint: string; through: string };
export type GoogleResult = ({ state: "complete"; previous: string | null } & Receipt)
  | { state: "blocked"; reason: "invalid" | "denied" | "retry" | "revoked" };

const issuer = "https://accounts.google.com";
type Grant = { iss: string; sub: string; scopes: readonly string[] };
type Exchange = (scopes: readonly string[], signal: AbortSignal) => Promise<Grant | null>;
export interface GoogleTransport {
  acquire: Exchange;
  refresh: Exchange;
  read(operation: Operation, resource: Resource, checkpoint: string | null, signal: AbortSignal): Promise<Receipt | null>;
}

export function simulatedGoogle(subject: string): GoogleTransport {
  const grant: Exchange = async scopes => ({ iss: issuer, sub: subject, scopes: [...scopes] });
  return {
    acquire: grant, refresh: grant,
    async read(operation, resource, previous) {
      const checkpoint = createHash("sha256").update(JSON.stringify([subject, operation, resource, previous])).digest("hex");
      return { operation, resource, checkpoint, through: new Date().toISOString() };
    },
  };
}

export function permissionChange(current: Permissions, action: string): Permissions | null {
  if (action === "revoke" && (current.gmail || current.calendar)) return { gmail: false, calendar: null, reauthorize: true };
  if (action === "gmail" && !current.gmail) return { ...current, gmail: true, reauthorize: false };
  if ((action === "primary" || action === "family") && action !== current.calendar) {
    return { ...current, calendar: action, reauthorize: false };
  }
  return null;
}

function requested(permissions: Permissions) {
  exact(permissions, "gmail", "calendar", "reauthorize");
  requireValid(typeof permissions.gmail === "boolean" && permissions.reauthorize === false &&
    (permissions.calendar === null || permissions.calendar === "primary" || permissions.calendar === "family"));
  const scopes = [];
  if (permissions.gmail) scopes.push("gmail.readonly");
  if (permissions.calendar) scopes.push("calendar.events.readonly");
  requireValid(scopes.length > 0);
  return Object.freeze(scopes);
}

export function validateGoogle(input: GoogleRequest) {
  exact(input, "scope", "epoch", "operation", "resource", "deadlineMs");
  exact(input.scope, "owner", "account", "generation");
  requireValid(integer(input.epoch) && integer(input.deadlineMs) && input.deadlineMs > 0 && input.deadlineMs <= 5000 &&
    ((input.operation === "messages.list" && input.resource === "mailbox") ||
     (input.operation === "events.list" && (input.resource === "primary" || input.resource === "family"))));
}

function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(Error("Cancelled"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export function createReader(subject: string, transport: GoogleTransport, restored?: Permissions,
  onLoss?: () => Promise<void>) {
  let authorized = restored && { ...restored };
  requireValid(typeof subject === "string" && !!subject.trim());
  const losses = new WeakMap<AbortController, Promise<void>>();
  let fence = new AbortController();
  let refreshing: { key: string; result: Promise<boolean> } | undefined;
  function suspend() {
    authorized = undefined;
    fence.abort();
    refreshing = undefined;
  }
  function invalidate() {
    suspend();
    fence = new AbortController();
  }
  function lose(generation: AbortController) {
    if (generation !== fence) return;
    losses.set(generation, Promise.resolve().then(onLoss).catch(() => undefined));
    invalidate();
  }
  async function exchange(method: Exchange, scopes: readonly string[], signal: AbortSignal, generation?: AbortController) {
    signal.throwIfAborted();
    // A definitive provider denial outlives individual waiters, including the last one.
    const result = method(scopes, signal).then(response => {
      let valid = false;
      if (response) {
        try {
          exact(response, "iss", "sub", "scopes");
          valid = response.iss === issuer && response.sub === subject && Array.isArray(response.scopes) &&
            response.scopes.length === scopes.length && scopes.every(scope => response.scopes.includes(scope));
        } catch { valid = false; }
      }
      if (!valid && generation) lose(generation);
      return valid;
    });
    return waitFor(result, signal);
  }
  async function authorize(permissions: Permissions, signal: AbortSignal) {
    invalidate();
    try {
      const snapshot = { ...permissions };
      const active = AbortSignal.any([signal, fence.signal, AbortSignal.timeout(5000)]);
      if (!await exchange(transport.acquire, requested(permissions), active) || active.aborted) return false;
      authorized = snapshot;
      return true;
    } catch { return false; }
  }
  async function read(input: GoogleRequest, permissions: Permissions, previous: string | null, signal: AbortSignal): Promise<GoogleResult> {
    let scopes;
    try {
      validateGoogle(input);
      if (!authorized || authorized.reauthorize || authorized.gmail !== permissions.gmail ||
          authorized.calendar !== permissions.calendar || permissions.reauthorize || !(input.resource === "mailbox" ? permissions.gmail : permissions.calendar === input.resource)) {
        return { state: "blocked", reason: "denied" };
      }
      scopes = requested(permissions);
    } catch { return { state: "blocked", reason: "invalid" }; }
    const { operation, resource, deadlineMs } = input;
    const generation = fence;
    const active = AbortSignal.any([signal, generation.signal, AbortSignal.timeout(deadlineMs)]);
    const key = scopes.join(" ");
    try {
      active.throwIfAborted();
      if (refreshing && refreshing.key !== key) return { state: "blocked", reason: "denied" };
      if (!refreshing) {
        const refreshSignal = AbortSignal.any([generation.signal, AbortSignal.timeout(5000)]);
        const result = exchange(transport.refresh, scopes, refreshSignal, generation).finally(() => {
          if (refreshing?.result === result) refreshing = undefined;
        });
        refreshing = { key, result };
      }
      await waitFor(refreshing.result, active);
      active.throwIfAborted();
      const result = transport.read(operation, resource, previous, active).then(receipt => {
        if (!receipt) lose(generation);
        return receipt;
      });
      const receipt = await waitFor(result, active);
      active.throwIfAborted();
      if (!receipt) throw Error("Access denied");
      exact(receipt, "operation", "resource", "checkpoint", "through");
      requireValid(receipt.operation === operation && receipt.resource === resource &&
        typeof receipt.checkpoint === "string" && /^[a-f0-9]{64}$/.test(receipt.checkpoint) &&
        typeof receipt.through === "string" && new Date(receipt.through).toISOString() === receipt.through);
      return { state: "complete", previous, ...receipt };
    } catch {
      const loss = losses.get(generation);
      if (loss) {
        await loss;
        return { state: "blocked", reason: "revoked" };
      }
      return { state: "blocked", reason: generation.signal.aborted ? "denied" : "retry" };
    }
  }
  return { authorize, invalidate, suspend, read };
}
