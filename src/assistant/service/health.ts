import { identity } from "./memory/keys.ts";
import { exact, integer } from "../../memory/engine.ts";
import { incompatible, locked, protocol, type WorkerMessage, type WorkerHealth } from "./protocol.ts";

export function checkedHealth(value: unknown, epoch?: string): WorkerHealth {
  if (!value || typeof value !== "object") throw Error(locked);
  exact(value, "protocol", "epoch", "coverage", "mode", "lastSuccess");
  const health = value as WorkerHealth;
  if (health.protocol !== protocol) throw Error(incompatible);
  if (health.coverage !== "synthetic" || !["working", "ready", "blocked"].includes(health.mode) ||
      typeof health.epoch !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(health.epoch) ||
      (epoch !== undefined && health.epoch !== epoch) ||
      (health.lastSuccess !== null && (!integer(health.lastSuccess) ||
        !Number.isFinite(new Date(health.lastSuccess).getTime())))) throw Error(locked);
  return health;
}

export function validEnvelope(reply: WorkerMessage, keys: ReadonlyMap<string, Buffer>) {
  try {
    if ("erased" in reply) {
      exact(reply, "erased", ...(reply.purged === true ? ["purged"] : []));
      return keys.has(identity(reply.erased));
    }
    if ("loss" in reply) {
      exact(reply, "loss");
      return integer(reply.loss.epoch) && keys.has(identity(reply.loss.scope));
    }
    if ("woke" in reply) {
      exact(reply, "woke");
      return reply.woke === true;
    }
    if ("prepared" in reply) {
      exact(reply, "prepared");
      return reply.prepared === true;
    }
    if ("error" in reply) {
      exact(reply, "error");
      return reply.error === incompatible || reply.error === "Stale or conflicting revision";
    }
    exact(reply, "value");
    return true;
  } catch { return false; }
}
