import { createHash, randomUUID } from "node:crypto";
import { nextOccurrence } from "../../core/time/recurrence.ts";
import type { BriefingControl, BriefingResponse, BriefingSchedule, BriefingSettings } from "../../shared/assistant-briefing.ts";
import type { engineeringAccess } from "../engineering-status.ts";
import type { PersonalStore } from "./store.ts";

type Access = Pick<ReturnType<typeof engineeringAccess>, "generation" | "settings" | "snapshot">;
type Input = Parameters<BriefingControl>[0];
export type SavedBriefing = BriefingSchedule & {
  generation: string; dashboard: string; expires: number; time: string; digest?: string;
};
const limit = 50;
const day = 86400000;
function interpret(text: string) {
  const match = /^(?:(?:brief me|send me (?:a |my )?(?:engineering )?briefing) )?(?:every weekday|weekdays|monday (?:to|through) friday) at (\d{1,2})(?::([0-5]\d))?\s*(am|pm)?(?: (?:on|about|for) blocked tickets and pending reviews)?[.!]?$/i.exec(text.trim());
  if (!match) return;
  const hour = Number(match[1]);
  const period = match[3]?.toLowerCase();
  if (period ? hour < 1 || hour > 12 : hour > 23 || !match[2]) return;
  const value = period ? hour % 12 + (period === "pm" ? 12 : 0) : hour;
  return String(value).padStart(2, "0") + ":" + (match[2] ?? "00");
}
function next(row: Pick<SavedBriefing, "zone" | "time">, now: number) {
  return nextOccurrence({ kind: "local", zone: row.zone, time: row.time, days: "weekdays" }, now);
}
function revise(row: SavedBriefing, now: number, summary: string, failed: boolean) {
  row.history.unshift({ at: now, summary, failed });
  row.history.length = Math.min(row.history.length, 20);
  row.revision++;
  row.paused = failed;
  row.next = failed ? null : next(row, now);
}

export function briefingService(store: PersonalStore, access: Access, zone: string) {
  const previews = new WeakMap<object, { ref: string; row: SavedBriefing; until: number }>();
  const authorized = (row: SavedBriefing) => row.zone === zone && row.generation === access.generation()
    && !["none", "unavailable"].includes(row.generation);

  async function settings(): Promise<BriefingSettings> {
    const { projects } = await access.settings();
    const rows = (await store.read()).briefings ?? [];
    return {
      projects: projects.filter(p => p.granted).map(p => ({ id: p.ref, name: p.name })),
      schedules: rows.map(row => {
        const { id, revision, request, projects, next, paused, history, zone } = row;
        return authorized(row) ? { id, revision, request, projects, next, paused, history, zone } :
          { id, revision, request: "Review project access", projects: [], next: null, paused: true, history: [], zone };
      })
    };
  }
  async function read(row: SavedBriefing) {
    if (!authorized(row)) throw Error("Access changed");
    const { projects } = await access.snapshot(row.dashboard, row.projects, limit);
    if (!authorized(row) || projects.length !== row.projects.length) throw Error("Scope changed");
    const decisions: string[] = [];
    let count = 0;
    for (const project of projects) {
      if (project.state !== "current") throw Error("Read failed");
      count += project.tickets.length;
      if (count > limit) throw Error("Limit exceeded");
      for (const ticket of project.tickets) {
        if (["blocked", "blocked_by_dependency", "execution_limit", "verification_failed", "interrupted",
          "awaiting_review", "awaiting_approval", "awaiting_operator"].includes(ticket.reason)) {
          decisions.push(project.name + " · " + ticket.title + " · " + ticket.reason.replaceAll("_", " ") + " · " + ticket.url);
        }
      }
    }
    const digest = createHash("sha256").update(JSON.stringify(projects)).digest("hex");
    return { digest, summary: decisions.join("\n") || "No blocked tickets or pending reviews." };
  }

  async function command(client: object, input: Input, dashboard: string, valid: () => boolean, now = Date.now()): Promise<BriefingResponse> {
    if (!valid()) throw Error("Session changed");
    if (input.action === "preview") {
      previews.delete(client);
      const time = typeof input.request === "string" && input.request.length <= 500 && interpret(input.request);
      if (!time) return { clarify: "Use " + zone + " time. Try “Every weekday at 9am”." };
      const generation = access.generation();
      const { projects, schedules } = await settings();
      const ids = input.projects;
      if (!Array.isArray(ids) || !ids.length || ids.length > 10 || new Set(ids).size !== ids.length ||
        !ids.every(id => projects.some(p => p.id === id))) throw Error("Select authorized projects");
      const prior = input.replace;
      if (prior && !schedules.some(r => r.id === prior.id && r.revision === prior.revision)) throw Error("Schedule changed");
      const row: SavedBriefing = { id: prior?.id ?? randomUUID(), revision: prior?.revision ?? 0,
        request: input.request.trim(), projects: [...ids], generation, dashboard, zone, time,
        expires: now + 30 * day, paused: false, next: next({ zone, time }, now), history: [] };
      if (!valid() || !authorized(row)) throw Error("Access changed");
      const ref = randomUUID();
      previews.set(client, { ref, row, until: Math.min(now + 300000, row.next!) });
      const times = [row.next!];
      while (times.length < 3) times.push(next(row, times.at(-1)!));
      return { preview: { ref, zone, expires: row.expires, projects: projects.filter(p => ids.includes(p.id)).map(p => p.name),
        next: times, destination: "Private Sam schedule", model: "Local rules, no model calls", limit } };
    }
    if (input.action === "confirm" || input.action === "sample") {
      const offer = previews.get(client);
      if (!offer || offer.ref !== input.ref || offer.until <= now || offer.row.dashboard !== dashboard || !authorized(offer.row))
        throw Error("Review again");
      const row = offer.row;
      if (input.action === "sample") {
        const { summary } = await read(row);
        if (!valid() || !authorized(row)) throw Error("Scope changed");
        return { sample: summary };
      }
      previews.delete(client);
      await store.update(data => {
        const rows = data.briefings ??= [];
        const index = rows.findIndex(r => r.id === row.id);
        const prior = rows[index];
        if (!valid() || !authorized(row) || (prior?.revision ?? 0) !== row.revision || (!prior && rows.length >= 10))
          throw Error("Schedule changed");
        if (prior) {
          if (prior.paused) { row.paused = true; row.next = null; }
          if (authorized(prior) && prior.dashboard === dashboard) {
            row.history = prior.history;
            if (prior.digest && JSON.stringify(prior.projects) === JSON.stringify(row.projects)) row.digest = prior.digest;
          }
        }
        rows[index < 0 ? rows.length : index] = { ...row, revision: row.revision + 1 };
      });
    } else if ("id" in input) {
      await store.update(data => {
        const rows = data.briefings ?? [];
        const row = rows.find(r => r.id === input.id);
        if (!valid() || !row || row.revision !== input.revision) throw Error("Schedule changed");
        if (input.action === "remove") { rows.splice(rows.indexOf(row), 1); return; }
        if (!["resume", "pause"].includes(input.action) || !authorized(row) || row.expires <= now || dashboard !== row.dashboard)
          throw Error("Review again");
        row.revision++;
        row.paused = input.action === "pause";
        row.next = row.paused ? null : next(row, now);
      });
    } else throw Error("Unsupported action");
    return { settings: await settings() };
  }

  async function tick(now: number, valid = () => true, dashboard?: string) {
    let wake = Infinity;
    for (const item of (await store.read()).briefings ?? []) {
      if (!valid() || item.paused || item.next === null) continue;
      const expired = now >= item.expires || !authorized(item) || (dashboard !== undefined && item.dashboard !== dashboard);
      if (!expired && item.next > now) { wake = Math.min(wake, item.next, item.expires); continue; }
      const result = expired ? null : await read(item).catch(() => null);
      await store.update(data => {
        const row = data.briefings?.find(r => r.id === item.id);
        if (!valid() || !row || row.revision !== item.revision || row.next !== item.next) return;
        if (!result || !authorized(row)) {
          revise(row, now, "Check access, ticket limit and expiry. Edit to review again.", true);
          return;
        }
        revise(row, now, row.digest === result.digest ? "Unchanged" : result.summary, false);
        row.digest = result.digest;
        wake = Math.min(wake, row.next!, row.expires);
      });
    }
    return wake;
  }
  return { settings, command, tick };
}
