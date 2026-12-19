import type { PersonalRecord } from "./contract.ts";
import type { createInference } from "./inference.ts";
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
    while (!signal.aborted) {
      const records = findSpace(await store.read(), grants)?.records ?? [];
      if (signal.aborted) return;
      const active = records.filter(row => !row.completed && !row.review);
      if (!active.length) return;
      const now = Date.now();
      const next = active.reduce((time, row) => Math.min(time, row.nextCheck ?? 0), Infinity);
      if (next > now) {
        // Check the wall clock after sleep without repeatedly opening the store.
        schedule(next - now);
        return;
      }
      const batch = active.map(row => {
        if (row.nextCheck && row.nextCheck > now) return row;
        const { links, ...source } = row;
        return links ? { ...source, previousLinks: links } : source;
      });
      const reviews = new Map<string, Pick<PersonalRecord, "review" | "nextCheck">>();
      const updates = await organizeMemory(batch, infer, signal, contextWindow, reviews, timeZone);
      if (signal.aborted) return;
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
            if (!row.reviewedLinks) row.links = row.unlinked ? [] : links;
            changed = true;
          }
        }
      }, signal);
      if (!changed) return;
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
