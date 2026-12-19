import { randomUUID } from "node:crypto";
import type { GoogleSource } from "../../connectors/google/index.ts";
import { localInstant } from "../../core/time/local-instant.ts";
import { localDayStart } from "../../core/time/recurrence.ts";
import type { DailyCounts } from "../../shared/assistant-activity.ts";
import { readSources, selectSources } from "./source-search.ts";
import { googleReaders, tool } from "./tools.ts";

const day = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function period(start: unknown, end: unknown, zone: string, now: number) {
  const today = localInstant(new Date(now).toISOString(), zone).slice(0, 10);
  const monday = Date.parse(today) - (new Date(today).getUTCDay() + 6) % 7 * day;
  const from = start === undefined && end === undefined ? date(monday) : start;
  const last = end ?? today;
  if (typeof from !== "string" || typeof last !== "string" || from > last || from > today) return;
  const lower = localDayStart(from, zone);
  localDayStart(last, zone);
  const through = last > today ? today : last;
  const until = through === today ? now : localDayStart(date(Date.parse(through) + day), zone);
  if (lower >= until) return;
  return { lower, until, from, through, today };
}

function identity({ account, collection }: { account: string; collection?: string }) {
  return collection === undefined ? { account } : { account, calendar: collection };
}

function scope(value: unknown) {
  return value === "all" ? undefined : value;
}

export function activityTurn(sources: GoogleSource[], timeZone: string, now = Date.now()) {
  const results = new Map<string, DailyCounts>();
  let used = false;
  const providers = [...new Set(sources.map(s => s.providerId))];
  const count = tool("count_by_day",
    "Count received messages (including archived mail) or calendar events by their local start day. Omit dates for this week, Monday through now. Includes all enabled sources of the chosen type unless narrowed. Report any gaps.",
    { source: "One of: " + providers.join(", "), account: "Optional account address to narrow the results.",
      calendar: "Optional calendar ID to narrow event counts.", from: "First local date, YYYY-MM-DD.",
      through: "Last local date, inclusive, YYYY-MM-DD. Defaults to today." }, ["source"], async (args, signal) => {
      const source = providers.find(p => p === args["source"]);
      if (!source) return { error: "Source unavailable" };
      if (source === "gmail" && args["calendar"] !== undefined) return { error: "Calendar is only valid for events." };
      const candidates = googleReaders(sources.filter(s => s.providerId === source));
      const selected = selectSources(candidates, scope(args["account"]), scope(args["calendar"]));
      if (!selected.length) return { error: "Source unavailable" };
      let range;
      try { range = period(args["from"], args["through"], timeZone, now); }
      catch { return { error: "Use valid local dates in YYYY-MM-DD format." }; }
      if (!range) return { error: "Choose a valid date range starting on or before today." };
      const { lower, until, from, through, today } = range;
      const last = Date.parse(through);
      if (last - Date.parse(from) >= 366 * day) {
        return { error: "Split the request into ranges of up to one year per call. Combine only complete results." };
      }
      const { results: pages, unavailable } = await readSources(selected, signal, async ({ reads, collection }) =>
        collection === undefined ? reads.received(lower, until, signal) : reads.eventStarts(collection, lower, until, signal));
      signal.throwIfAborted();
      used = true;
      if (!pages.length) return { coverage: "unavailable", unavailable: unavailable.map(identity),
        error: "Could not verify the full range. Do not report a count." };
      const counts = new Map<string, number>();
      const seen = new Map<string, number | string>();
      for (const { source: reader, value } of pages) {
        for (const item of value) {
          if (typeof item !== "number") {
            const id = JSON.stringify([reader.collection, item.id]);
            if (seen.has(id)) {
              if (seen.get(id) !== item.start) return { coverage: "unavailable", error: "Conflicting event times. Check again before reporting totals." };
              continue;
            }
            seen.set(id, item.start);
          }
          const entry = typeof item === "number" ? item : item.start;
          if (typeof entry === "number" && (entry < lower || entry >= until)) continue;
          const key = typeof entry === "string" ? entry : localInstant(new Date(entry).toISOString(), timeZone).slice(0, 10);
          if (key >= from && key <= through) counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      const days: DailyCounts["days"] = [];
      for (let at = Date.parse(from); at <= last; at += day) {
        const key = date(at);
        const partial = key === today || unavailable.length > 0;
        days.push({ date: key, value: counts.get(key) ?? (partial ? null : 0), coverage: partial ? "partial" : "complete" });
      }
      const data: DailyCounts = { source, unit: source === "gmail" ? "messages" : "events", timeZone,
        from, through, asOf: new Date(now).toISOString(), days,
        provenance: unavailable.length ? pages.map(page => identity(page.source)) : selected.map(identity) };
      if (unavailable.length) return { ...data, coverage: "partial", unavailable: unavailable.map(identity) };
      const resultRef = randomUUID();
      results.set(resultRef, data);
      return { resultRef, ...data };
    });
  return { tools: providers.length ? [count] : [], resolve: (ref: string) => results.get(ref), used: () => used };
}
