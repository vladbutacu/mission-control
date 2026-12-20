import type { PersonalRecord } from "./contract.ts";
import type { createInference } from "./inference.ts";
import { ContextExceeded } from "./provider.ts";
import { linkSnapshot } from "./memory-link-review.ts";
import { organizeMemory } from "./memory-organizer.ts";
import { findSpace, type PersonalStore } from "./store.ts";

export const reviewDay = 86_400_000;

export function memoryMaintenance(store: PersonalStore, infer: ReturnType<typeof createInference>,
  contextWindow: number | undefined, grantsForSession: () => Promise<string[]>, refresh: () => void, timeZone: string) {
  let timer: NodeJS.Timeout | undefined;
  let controller: AbortController | undefined;
  let running = Promise.resolve();

  async function run(signal: AbortSignal) {
    const grants = await grantsForSession();
    const deferred = new Set<string>();
    let isolated = false;
    while (!signal.aborted) {
      const records = findSpace(await store.read(), grants)?.records ?? [];
      if (signal.aborted) return;
      const active = records.filter(row => !row.completed && !row.review && !deferred.has(row.ref));
      if (!active.length) return deferred.size ? schedule(3_600_000) : undefined;
      const now = Date.now();
      const next = active.reduce((time, row) => Math.min(time, row.nextCheck ?? 0), Infinity);
      if (next > now) {
        // Check the wall clock after sleep without repeatedly opening the store.
        schedule(deferred.size ? Math.min(next - now, 3_600_000) : next - now);
        return;
      }
      const due = active.find(row => (row.nextCheck ?? 0) <= now)!;
      const batch = (isolated ? [due] : active).map(row => {
        if (row.nextCheck && row.nextCheck > now) return row;
        const { links, ...source } = row;
        return links ? { ...source, previousLinks: links } : source;
      });
      const reviews = new Map<string, Pick<PersonalRecord, "review" | "nextCheck">>();
      const deadline = new AbortController();
      const timeout = setTimeout(() => deadline.abort(), 90_000);
      const attempt = AbortSignal.any([signal, deadline.signal]);
      let updates;
      try {
        updates = await organizeMemory(batch, infer, attempt, contextWindow, reviews, timeZone);
      } catch (error) {
        if (!(error instanceof ContextExceeded) || attempt.aborted) throw error;
        // A provider can have a smaller window than configured. Retry one source with its own identities.
        if (isolated) deferred.add(due.ref);
        isolated = true;
        continue;
      } finally {
        clearTimeout(timeout);
      }
      attempt.throwIfAborted();
      if (!updates.size) return schedule(3_600_000);
      let changed = false;
      await store.update(data => {
        const current = findSpace(data, grants)?.records;
        // A link can depend on any other identity in the snapshot.
        if (!current || current.length !== records.length ||
          current.some((row, i) => row.ref !== records[i]?.ref || row.review !== records[i]?.review ||
            linkSnapshot(row) !== linkSnapshot(records[i]!))) return;
        for (const row of current) {
          const links = updates.get(row.ref);
          if (!row.completed && !row.review && links) {
            const assessment = reviews.get(row.ref);
            if (assessment?.review) row.review = assessment.review;
            const checked = Date.now();
            row.nextCheck = Math.min(checked + reviewDay, Math.max(checked + 60_000, assessment?.nextCheck ?? Infinity));
            delete row.identities;
            if (!row.reviewedLinks && !(isolated && row.links?.length)) row.links = row.unlinked ? [] : links;
            changed = true;
          }
        }
      }, signal);
      if (!changed) return;
      isolated = false;
      refresh();
    }
  }

  function cancel() {
    clearTimeout(timer);
    controller?.abort();
  }

  function schedule(delay = 1000) {
    cancel();
    const { signal } = controller = new AbortController();
    const at = Date.now() + delay;
    function wait() {
      if (signal.aborted) return;
      const remaining = at - Date.now();
      if (remaining > 0) {
        timer = setTimeout(wait, Math.min(remaining, 60_000));
        timer.unref();
        return;
      }
      running = running.then(() => run(signal)).catch(() => {
        if (!signal.aborted) schedule(60_000);
      });
    }
    wait();
  }

  return { schedule, cancel, async close() { cancel(); await running; } };
}
