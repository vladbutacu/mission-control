import { scopedDomains, unionScopes, type StateScope } from "@ui/app/scopes.js";
import type { AppState } from "@ui/app/types.js";
import { domainsOverlap, readStatePages } from "./state-pages.js";

export function createScopedRefresh(
  current: () => AppState | null,
  apply: (next: AppState, scopes: StateScope[]) => void,
  loadFull: (signal: AbortSignal, force: boolean) => Promise<void>
) {
  let running: StateScope[] = [];
  let pending: StateScope[] = [];
  let active: AbortController | null = null;
  let timer: number | undefined;
  let retries = 0;
  let deferredTasks = false;

  function reset() {
    window.clearTimeout(timer);
    timer = undefined;
    pending = [];
    running = [];
    active?.abort();
    active = null;
    retries = 0;
    deferredTasks = false;
  }

  function arm(delay: number) {
    if (!active && timer === undefined && pending.length) {
      timer = window.setTimeout(() => {
        timer = undefined;
        void flush();
      }, delay);
    }
  }

  async function flush() {
    if (active || !pending.length) return;
    const batch = pending;
    running = batch;
    pending = [];
    const request = new AbortController();
    active = request;
    let delay = 150;
    try {
      if (batch.includes("all")) {
        await loadFull(request.signal, true);
        return;
      }
      const domains = scopedDomains(batch);
      if (!current() || !domains.length) return;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)]);
      const merge = await readStatePages(domains, signal, !current()?.workflows);
      const state = current();
      if (request.signal.aborted || !state) return;
      const changed = scopedDomains(pending);
      const ready: StateScope[] = [];
      const stale: StateScope[] = [];
      for (const scope of batch) {
        const superseded = domainsOverlap(scopedDomains([scope]), changed);
        // Let one newer task snapshot win, then publish even if more events arrived.
        const publishTasks = deferredTasks && scopedDomains([scope]).includes("tasks");
        (superseded && !publishTasks ? stale : ready).push(scope);
      }
      deferredTasks = scopedDomains(stale).includes("tasks");
      pending = unionScopes(stale, pending);
      if (ready.length) apply(merge(state, scopedDomains(ready)), ready);
      retries = 0;
    } catch {
      if (request.signal.aborted) return;
      pending = unionScopes(batch, pending);
      delay = Math.min(30000, 500 * 2 ** retries++);
    } finally {
      if (active === request) {
        running = [];
        active = null;
        arm(delay);
      }
    }
  }

  async function navigate() {
    const resume = unionScopes(running.filter(scope => scope !== "all"), pending);
    reset();
    pending = resume;
    const request = new AbortController();
    active = request;
    try {
      await loadFull(request.signal, false);
    } finally {
      if (active === request) {
        active = null;
        arm(0);
      }
    }
  }

  function full() {
    reset();
    pending = ["all"];
    void flush();
  }

  function schedule(scopes: StateScope[]) {
    if (scopes.includes("all")) return full();
    pending = unionScopes(pending, scopes);
    arm(150);
  }

  return { schedule, full, reset, navigate };
}
