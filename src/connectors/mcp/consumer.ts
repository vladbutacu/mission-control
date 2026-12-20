import { isDeepStrictEqual } from "node:util";
import { bindingDigest, type Binding, type Entry } from "./contract.ts";
import type { Batch } from "./client.ts";

export function conflicts(binding: Binding, currentGrant: () => string | null, start: string, end: string) {
  const scope = bindingDigest(binding);
  const kind = binding.kind;
  let latest: Extract<Batch, { items: Entry[] }> | undefined;
  const retired = new Set<string>();
  const key = (item: Entry) => JSON.stringify([item.id, item.revision]);
  let current = false;

  return {
    coverage(): "unknown" | "stale" | "current" {
      if (!latest || currentGrant() !== scope) return "unknown";
      return current ? "current" : "stale";
    },
    apply(batch: Batch) {
      if (batch.state !== "blocked" && (batch.intent !== "monitor" ||
        batch.kind !== kind || batch.scope !== scope)) return false;
      current = false;
      if (batch.state !== "complete" || currentGrant() !== scope) return false;
      if (latest) {
        if (latest.through >= batch.through || latest.checkpoint === batch.checkpoint) {
          current = isDeepStrictEqual(latest, batch);
          return current;
        }
        if (batch.items.some(item => retired.has(key(item)))) return false;
        const incoming = new Map(batch.items.map(item => [item.id, item]));
        for (const prior of latest.items) {
          const item = incoming.get(prior.id);
          if (item?.revision === prior.revision && !isDeepStrictEqual(item, prior)) return false;
        }
        for (const prior of latest.items) {
          if (incoming.get(prior.id)?.revision !== prior.revision) retired.add(key(prior));
        }
      }
      latest = structuredClone(batch);
      current = true;
      return true;
    },
    active() {
      if (!latest || currentGrant() !== scope) return [];
      return structuredClone(latest.items.filter(item => item.status === "active" &&
        item.start < end && item.end > start));
    },
  };
}
