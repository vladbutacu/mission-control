import { randomUUID } from "node:crypto";
import type { StatePage } from "../../shared/state-scopes.ts";

type Fields = Record<string, unknown>;
interface PendingPage {
  snapshot: string;
  fields: Fields;
  part: number;
  limit: number;
  expires: number;
}

export function createStatePages() {
  const pending = new Map<string, PendingPage>();

  function page({ snapshot, fields, part, limit, expires }: PendingPage): StatePage<Fields> {
    const data: Fields = {};
    const remaining: Fields = {};
    const start = part * limit;
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) {
        if (!part || start < value.length) data[key] = value.slice(start, start + limit);
        if (value.length > start + limit) remaining[key] = part ? value : structuredClone(value);
      } else if (!part) {
        data[key] = value;
      }
    }
    const next = Object.keys(remaining).length ? randomUUID() : null;
    if (next) {
      for (const [key, entry] of pending) {
        if (entry.expires <= Date.now() || pending.size >= 8) pending.delete(key);
      }
      pending.set(next, { snapshot, fields: remaining, part: part + 1, limit, expires });
    }
    return { snapshot, part, data, next };
  }

  return {
    first(fields: Fields, limit: number) {
      return page({ snapshot: randomUUID(), fields, part: 0, limit, expires: Date.now() + 60_000 });
    },
    resume(cursor: string) {
      const entry = pending.get(cursor);
      pending.delete(cursor);
      if (entry && entry.expires > Date.now()) return page(entry);
      return null;
    }
  };
}
