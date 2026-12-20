import { GoogleReset, type GoogleDelta } from "../../connectors/google/changes.ts";
import type { GoogleSource } from "../../connectors/google/index.ts";
import type { GoogleMonitoring } from "../../shared/google-connectors.ts";
import { invalidate, type Advice } from "./advice.ts";
import type { PersonalProfile } from "./contract.ts";
import type { Feed, PersonalStore } from "./store.ts";

export type Resource = { key: string; source: GoogleSource; calendarId?: string };
type Progress = GoogleMonitoring & { previousGap?: boolean; next: number; failures: number };
type Options = {
  store: PersonalStore;
  sources(): Promise<GoogleSource[]>;
  notify(): void;
  review?(checked: Resource[], signal: AbortSignal): Promise<void>;
  now?: () => number;
};

const interval = 5 * 60_000;

function resources(sources: GoogleSource[]): Resource[] {
  return sources.flatMap(source => {
    if (!source.monitor) return [];
    const ids = source.providerId === "gmail" ? [undefined] : source.calendars.map(c => c.id);
    return ids.map(calendarId => ({
      key: JSON.stringify([source.calendarKeys?.find(entry => entry.id === calendarId)?.key ?? source.monitor, calendarId]),
      source, ...(calendarId && { calendarId }),
    }));
  });
}

function apply(feed: Feed, batch: GoogleDelta, now: number) {
  const pending = new Map(feed.pending.map(item => [item.id, item]));
  for (const change of batch.changes) pending.set(change.id, change);
  feed.pending = [...pending.values()];
  feed.cursor = batch.cursor;
  if (batch.backlog) feed.backlog = batch.backlog;
  else {
    delete feed.backlog;
    feed.checkedAt = now;
  }
}

function backoff(error: unknown, failures: number) {
  const retry = error instanceof Error && "retryAfterMs" in error ? Number(error.retryAfterMs) : 0;
  return Math.max(Number.isFinite(retry) ? retry : 0, Math.min(60 * 60_000, 30_000 * 2 ** Math.min(failures, 7)));
}

export function createMonitor({ store, sources, now = Date.now, notify, review }: Options) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller = new AbortController();
  let active: Resource[] = [];
  const progress = new Map<string, Progress>();
  let running: Promise<void> | undefined;
  let previous = Promise.resolve();
  let unavailable = false;
  let closed = false;
  let reviewFailed = false;
  let reviewing = false;

  function visible(row: Advice) {
    return !row.recheck && !unavailable && !closed && row.access.every(key => {
      const feed = progress.get(key);
      return feed && feed.checkedAt && feed.state !== "delayed" && active.some(r => r.key === key);
    });
  }

  function project(advice: Advice[] = []): Pick<PersonalProfile, "inbox" | "monitoring" | "previousGap"> {
    const states = active.map(r => progress.get(r.key)?.state);
    const checking = reviewing || !states.length || states.includes(undefined) || states.includes("checking");
    const monitoring = unavailable || states.includes("delayed") ? "delayed" : states.includes("gap") ? "gap" :
      reviewFailed ? "review-failed" : checking ? "checking" : "current";
    const previousGap = active.some(r => progress.get(r.key)?.previousGap);
    return { monitoring, ...(previousGap && { previousGap }), inbox: advice.filter(visible).map(row => row.item) };
  }

  function status(id: string): GoogleMonitoring {
    const feeds = active.filter(r => r.source.monitor === id).map(({ calendarId, key }) => {
      const item = progress.get(key);
      const state: GoogleMonitoring["state"] = unavailable ? "delayed" : item?.state ?? "checking";
      return { calendarId, state, ...(item?.checkedAt && { checkedAt: item.checkedAt }) };
    });
    if (!feeds.length) return { state: unavailable ? "delayed" : "checking" };
    const checkedAt = Math.min(...feeds.map(item => item.checkedAt ?? 0));
    const state = (["gap", "delayed", "checking"] as const).find(s => feeds.some(row => row.state === s)) ?? "current";
    const calendars = feeds.flatMap(({ calendarId, ...status }) => calendarId ? [{ id: calendarId, ...status }] : []);
    return { state, ...(checkedAt && { checkedAt }), ...(calendars.length && { calendars }) };
  }

  async function poll(resource: Resource, saved: Feed, signal: AbortSignal) {
    const { key, source, calendarId } = resource;
    const prior = progress.get(key);
    if (prior && prior.next > now()) return;
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    try {
      const result = await source.reads.changes(calendarId, saved.cursor, attempt, saved.backlog);
      attempt.throwIfAborted();
      const at = now();
      await store.update(data => {
        const feed = data.feeds.find(row => row.key === key);
        if (!feed || feed.cursor !== saved.cursor) throw Error("Source changed");
        invalidate(data, key, result.changes);
        apply(feed, result, at);
      }, attempt);
      signal.throwIfAborted();
      if (result.backlog) {
        progress.set(key, { state: "checking", next: at, failures: 0 });
        return;
      }
      progress.set(key, { state: "current", previousGap: !!saved.interrupted, checkedAt: at,
        next: at + interval + Math.floor(Math.random() * 15_000), failures: 0 });
    } catch (error) {
      if (signal.aborted) return;
      const expired = error instanceof GoogleReset;
      if (expired) {
        await store.update(data => {
          const feed = data.feeds.find(row => row.key === key);
          if (!feed) return;
          invalidate(data, key);
          delete feed.cursor;
          delete feed.backlog;
          feed.pending = [];
          feed.interrupted = true;
        }, signal);
      }
      const failures = (prior?.failures ?? 0) + 1;
      progress.set(key, { state: expired ? "gap" : "delayed", previousGap: !!saved.interrupted, ...(saved.checkedAt && { checkedAt: saved.checkedAt }), failures,
        next: now() + (expired && saved.cursor ? 0 : backoff(error, failures - 1)) });
    }
  }

  function schedule(signal: AbortSignal, delay: number) {
    if (signal.aborted) return;
    timer = setTimeout(() => void check(), Math.max(0, Math.min(delay, 2_147_483_647)));
    timer.unref();
  }

  async function run(signal: AbortSignal) {
    signal.throwIfAborted();
    const linked = await sources();
    const next = resources(linked);
    signal.throwIfAborted();
    active = next;
    const saved = await store.update(data => {
      const retained = new Map(data.feeds.map(feed => [feed.key, feed]));
      for (const key of retained.keys()) if (!next.some(row => row.key === key)) invalidate(data, key);
      data.feeds = next.map(({ key }) => retained.get(key) ?? { key, pending: [] });
    }, signal);
    unavailable = false;
    if (!next.length) return;
    reviewing = !!review;
    if (reviewing) notify();
    let index = 0;
    async function worker() {
      while (index < next.length && !signal.aborted) {
        const i = index++;
        await poll(next[i]!, saved.feeds[i]!, signal);
      }
    }
    const workers = await Promise.allSettled(Array.from({ length: Math.min(4, next.length) }, worker));
    if (workers.some(result => result.status === "rejected")) throw Error("Monitoring interrupted");
    signal.throwIfAborted();
    if (review) {
      const checked = next.filter(r => {
        const feed = progress.get(r.key);
        return feed?.checkedAt && !feed.failures;
      });
      try {
        await review(checked, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
        reviewFailed = false;
      } catch {
        if (signal.aborted) return;
        reviewFailed = true;
      }
    }
    signal.throwIfAborted();
    reviewing = false;
    notify();
    schedule(signal, Math.min(...next.map(r => progress.get(r.key)!.next)) - now());
  }

  function check() {
    if (closed) return Promise.resolve();
    if (running) return running;
    clearTimeout(timer);
    const { signal } = controller;
    const cycle = previous.then(() => run(signal)).catch(() => {
      if (signal.aborted) return;
      unavailable = true;
      notify();
      schedule(signal, interval);
    }).finally(() => { if (running === cycle) running = undefined; });
    previous = running = cycle;
    return cycle;
  }

  function reset() {
    clearTimeout(timer);
    controller.abort();
    controller = new AbortController();
    progress.clear();
    reviewFailed = false;
    reviewing = false;
    active = [];
    running = undefined;
    return check();
  }

  return {
    status, check, reset, project, visible,
    async close() {
      closed = true;
      clearTimeout(timer);
      controller.abort();
      await previous;
    },
  };
}
