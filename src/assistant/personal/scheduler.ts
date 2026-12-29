import { nextOccurrence } from "../../core/time/recurrence.ts";
import type { DesktopReminder } from "./desktop-reminder.ts";
import { quietHours } from "./reminder-time.ts";
import { morning, settleReminders, type Reminder } from "./reminders.ts";
import { runReviews } from "./routines.ts";
import { findSpace, type PersonalState, type PersonalStore } from "./store.ts";

type Access = { grants: string[]; current(): boolean; count(state: PersonalState): number | undefined };

const viewerGrace = 5000;

function claimDesktop(rows: Reminder[], now: number, zone: string) {
  const ids = new Set<string>();
  let late = false;
  let next = Infinity;
  const quiet = quietHours(now, zone);
  const deferred = new Set<Reminder>();
  for (const row of rows) {
    const { notice } = row;
    if (row.desktop || notice.state !== "queued" || notice.from > now || quietHours(notice.from, zone)) continue;
    if (quiet) {
      deferred.add(row);
      continue;
    }
    if (notice.from + viewerGrace > now) {
      next = Math.min(next, notice.from + viewerGrace);
      continue;
    }
    // A crash between commit and OS handoff must never replay a possibly dispatched alert.
    notice.state = "uncertain";
    if (notice.until <= now) {
      row.late = true;
      late = true;
    }
    ids.add(notice.id);
  }
  if (deferred.size) next = nextOccurrence({ kind: "local", zone, time: "08:00", days: "daily" }, now);
  return { ids, late, next, deferred };
}

export function createScheduler(store: PersonalStore, zone: string, notify: () => void, access: () => Promise<Access>,
  deliver?: DesktopReminder, briefings?: (now: number, valid: () => boolean) => Promise<number>) {
  let timer: ReturnType<typeof setTimeout>;
  let running = Promise.resolve();
  let stopped = false;
  function schedule(at: number, watching = false) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const due = Date.now() >= at;
      void refresh().then(() => { if (!stopped && due) notify(); });
    }, Math.max(0, Math.min(watching ? 15_000 : 2147483647, at - Date.now())));
    timer.unref();
  }
  function refresh() {
    running = running.then(async () => {
      if (stopped) return;
      const scope = await access();
      const now = Date.now();
      let next = morning(now, zone);
      let watching = false;
      let claim: ReturnType<typeof claimDesktop> | undefined;
      const data = await store.update(data => {
        if (!scope.current() || stopped) return;
        const active = findSpace(data, scope.grants);
        if (deliver && active?.reminders?.length) {
          claim = claimDesktop(active.reminders, now, zone);
          next = Math.min(next, claim.next);
        }
        for (const space of data.spaces ?? []) settleReminders(space, now, claim?.deferred);
        if (!active?.routines?.length) return;
        const review = runReviews(active, now, scope.count(data));
        watching = Number.isFinite(review);
        next = Math.min(next, review);
      });
      if (deliver && claim?.ids.size) {
        const { ids, late } = claim;
        const ready = scope.current() && !stopped && !quietHours(Date.now(), zone);
        const accepted = ready ? await deliver({ late, count: ids.size }).catch(() => undefined) : "deferred";
        if (!ready) watching = true;
        if (accepted !== undefined) await store.update(data => {
          for (const row of findSpace(data, scope.grants)?.reminders ?? []) {
            if (!ids.has(row.notice.id) || row.notice.state !== "uncertain" || row.desktop) continue;
            if (accepted === "deferred") {
              row.notice.state = "queued";
              delete row.late;
              continue;
            }
            row.desktop = accepted ? "handed-off" : "refused";
            if (!accepted) row.notice.state = row.notice.until > Date.now() ? "queued" : "expired";
          }
        });
        if (scope.current() && !stopped) notify();
      }
      for (const { notice, lease } of findSpace(data, scope.grants)?.reminders ?? []) {
        watching ||= notice.until > now;
        for (const at of [notice.from, notice.until, lease]) if (at && at > now) next = Math.min(next, at);
      }
      if (briefings && scope.current() && !stopped) {
        const wake = await briefings(now, () => !stopped && scope.current());
        next = Math.min(next, wake);
        watching ||= Number.isFinite(wake);
      }
      schedule(next, watching || !!claim?.deferred.size);
    }).catch(() => schedule(Date.now() + 30_000));
    return running;
  }
  return { refresh, async close() { stopped = true; clearTimeout(timer); await running; } };
}
