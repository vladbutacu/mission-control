import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { GoogleConnectors, GoogleSource } from "../../connectors/google/index.ts";
import { dispatchReply, replyTarget, reconcileReply } from "../../connectors/google/gmail-reply.ts";
import { entries, record, requireGoogle, string } from "../../connectors/google/reads.ts";
import type { GoogleChangeDraft, GooglePreview, GoogleReceipt } from "./contract.ts";
import type { Offer } from "./decisions.ts";
import type { ReadTool } from "./inference.ts";
import { tool } from "./tools.ts";

type Scope = { kind: "mail" | "event"; access: string; account: string; calendarId?: string };
type WriteGrant = Scope & { id: string; expiresAt: number };
type Dispatch = { key: string; grant: WriteGrant; change: GoogleChangeDraft; version?: string };
export type GoogleEffects = {
  mode: "disposable";
  grant(scope: Scope, signal: AbortSignal): Promise<WriteGrant | undefined>;
  apply(request: Dispatch, signal: AbortSignal): Promise<void>;
  readBack(request: Dispatch, signal: AbortSignal): Promise<GoogleChangeDraft | undefined>;
};

type Binding = { source: GoogleSource; scope: Scope; grant?: WriteGrant; version?: string; replyGrant?: string; moveGrant?: string };
type Save = (receipt: GoogleReceipt, key?: string, sourceGrant?: string) => Promise<boolean>;

function email(input: Record<string, unknown>) {
  const to = string(input["to"]).trim();
  const subject = string(input["subject"]);
  const body = string(input["body"]);
  requireGoogle(/^[^\s,;<>@]+@[^\s,;<>@]+$/u.test(to) && to.length <= 254 && !/\p{Cc}/u.test(to + subject) &&
    subject.length <= 512 && body.length <= 8192);
  return { to, subject, body };
}

function times(input: Record<string, unknown>) {
  const start = string(input["start"]);
  const end = string(input["end"]);
  for (const time of [start, end]) {
    const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?(Z|[+-](\d\d):(\d\d))$/.exec(time);
    if (!match) throw Error("Use an ISO date and time with an explicit UTC offset.");
    if (match[7] === "-00:00") throw Error("Use a known UTC offset for the proposed time.");
    requireGoogle(Number(match[8] ?? 0) <= 23 && Number(match[9] ?? 0) <= 59 &&
      Number(match[4]) <= 23 && Number(match[5]) <= 59 && Number(match[6] ?? 0) <= 59 &&
      new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).toISOString().slice(0, 10) === time.slice(0, 10));
  }
  if (!(Date.parse(start) < Date.parse(end))) throw Error("The proposed end must be after the start.");
  return { start, end };
}

async function eventConflicts(source: GoogleSource, calendarId: string, eventId: string,
  range: { start: string; end: string }, signal: AbortSignal) {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let page: string | undefined;
  let timeZone = "UTC";
  for (let count = 0; count < 100; count++) {
    const result = record(await source.reads.events(calendarId, range.start, range.end, undefined, page, signal));
    if (typeof result["timeZone"] === "string") timeZone = result["timeZone"];
    rows.push(...entries(result["events"]));
    if (typeof result["nextPageToken"] !== "string") { page = undefined; break; }
    page = result["nextPageToken"];
    requireGoogle(!seen.has(page));
    seen.add(page);
  }
  requireGoogle(page === undefined);
  const localDate = (time: string) => {
    const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(time));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(row => row.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  };
  const proposedStartDate = localDate(range.start);
  const proposedEndDate = localDate(new Date(Date.parse(range.end) - 1).toISOString());
  return rows.flatMap(row => {
    if (row["id"] === eventId || row["status"] === "cancelled") return [];
    const start = record(row["start"]);
    const end = record(row["end"]);
    const begin = start["dateTime"] ?? start["date"];
    const finish = end["dateTime"] ?? end["date"];
    if (typeof begin !== "string" || typeof finish !== "string") return [];
    const allDay = start["date"] === begin;
    const overlaps = allDay ? begin <= proposedEndDate && finish > proposedStartDate
      : Date.parse(begin) < Date.parse(range.end) && Date.parse(finish) > Date.parse(range.start);
    if (!overlaps) return [];
    return [{ title: typeof row["summary"] === "string" ? row["summary"] : "Busy", from: begin, until: finish }];
  });
}

function selected(sources: GoogleSource[], account: unknown) {
  const rows = sources.filter(row => account === row.email || account === undefined);
  const [source] = rows;
  requireGoogle(source && rows.length === 1 && source.grant);
  return source;
}

export function googleActions(provider?: GoogleEffects, google?: GoogleConnectors) {
  const bindings = new WeakMap<GooglePreview, Binding>();

  async function allowed(scope: Scope, signal: AbortSignal) {
    if (provider?.mode !== "disposable") return;
    const grant = await provider.grant({ ...scope }, signal);
    if (!grant || !grant.id || grant.id === scope.access || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() ||
        grant.account !== scope.account || grant.access !== scope.access || grant.kind !== scope.kind ||
        grant.calendarId !== scope.calendarId) return;
    return { ...grant };
  }

  async function prepare(source: GoogleSource, change: GoogleChangeDraft, signal: AbortSignal, calendarId?: string, version?: string) {
    requireGoogle(source.grant);
    const scope = { account: source.email, access: source.grant, kind: change.kind, ...(calendarId && { calendarId }) };
    let grant = await allowed(scope, signal);
    let moveGrant: string | undefined;
    if (change.kind === "event" && google) {
      const access = await google.calendarMoveAccess(source);
      if (access && access.expiresAt > Date.now()) {
        moveGrant = access.id;
        grant = { id: access.id, expiresAt: access.expiresAt, ...scope };
      }
    }
    const preview: GooglePreview = { ref: randomUUID(), kind: "google", change, allowed: !!grant };
    bindings.set(preview, { source, scope, ...(grant && { grant }), ...(version && { version }), ...(moveGrant && { moveGrant }) });
    return preview;
  }

  function tools(sources: GoogleSource[], offer: Offer) {
    const mail = sources.filter(source => source.providerId === "gmail");
    const calendars = sources.filter(source => source.providerId === "google-calendar");
    const result: ReadTool[] = [];
    const submit = (preview: GooglePreview) => {
      return offer(preview) ?? { status: "Local preview only. Nothing sent or changed.", canConfirm: preview.allowed };
    };
    if (mail.length) result.push(tool("propose_email", "Prepare a plain text email for review. Never sends mail.",
      { account: "Gmail address to send from", to: "One recipient email address", subject: "Subject", body: "Exact email text" },
      ["to", "subject", "body", ...(mail.length > 1 ? ["account"] : [])], async (args, signal) => {
        const source = selected(mail, args["account"]);
        return submit(await prepare(source, { kind: "mail", account: source.email, ...email(args) }, signal));
      }));
    if (mail.length) result.push(tool("propose_gmail_reply", "Prepare a plain text reply to the latest message in one Gmail thread. Never sends mail.",
      { account: "Gmail address", thread: "Thread ID from read_gmail", body: "Exact reply text" },
      ["thread", "body", ...(mail.length > 1 ? ["account"] : [])], async (args, signal) => {
        const source = selected(mail, args["account"]);
        const target = replyTarget(await source.reads.thread(string(args["thread"]), signal));
        const body = string(args["body"]);
        requireGoogle(body.length <= 8192);
        const access = await google?.replyAccess(source);
        const change: GoogleChangeDraft = { kind: "mail", account: source.email, to: target.to, subject: target.subject, body, reply: target };
        const preview: GooglePreview = { ref: randomUUID(), kind: "google", change, allowed: !!access };
        bindings.set(preview, { source, scope: { kind: "mail", account: source.email, access: source.grant! },
          ...(access && { replyGrant: access.id }) });
        return submit(preview);
      }));
    if (calendars.length) result.push(tool("propose_event_move", "Propose moving one timed event found by calendar_events. Never changes an event.",
      { account: "Calendar account", calendar: "Calendar ID", event: "Event ID", start: "New RFC3339 start", end: "New RFC3339 end" },
      ["calendar", "event", "start", "end"], async (args, signal) => {
        const id = string(args["calendar"]);
        const source = selected(calendars.filter(row => row.calendars.some(c => c.id === id)), args["account"]);
        const calendar = source.calendars.find(row => row.id === id)!;
        const currentCalendars = await source.reads.calendars(signal);
        const liveCalendar = currentCalendars.find(row => row.id === id);
        if (!liveCalendar?.writable) throw Error("This calendar is read-only.");
        const event = string(args["event"]);
        let current;
        try { current = await source.reads.event(id, event, signal); }
        catch (error) {
          if (typeof error === "object" && error !== null && "status" in error && error.status === 404) {
            throw Error("This event was deleted.");
          }
          throw error;
        }
        const { version, ...original } = current;
        if (original.allDay) throw Error("All-day events cannot be moved.");
        if (original.recurring) throw Error("Recurring events cannot be moved.");
        if (!original.writable) throw Error("This calendar is read-only.");
        if (original.attendeesOmitted) throw Error("Google did not return the full participant list, so notification behavior cannot be confirmed.");
        const proposed = times(args);
        const conflicts = await eventConflicts(source, id, event, proposed, signal);
        const change: GoogleChangeDraft = { kind: "event", account: source.email, calendar: calendar.label,
          event, ...original, startTimeZone: original.startTimeZone ?? liveCalendar.timeZone ?? "UTC",
          endTimeZone: original.endTimeZone ?? liveCalendar.timeZone ?? "UTC", ...proposed, conflicts,
          notification: original.attendees.length ? "all" : "none" };
        return submit(await prepare(source, change, signal, id, version));
      }));
    return result;
  }

  async function revise(preview: GooglePreview, raw: string) {
    const binding = bindings.get(preview);
    requireGoogle(binding);
    const value = record(JSON.parse(raw));
    const prior = preview.change;
    const fields = prior.kind === "mail" ? email(value) : times(value);
    requireGoogle(Object.keys(value).length === Object.keys(fields).length);
    if (prior.kind === "mail" && prior.reply) {
      requireGoogle("to" in fields && fields.to === prior.to && fields.subject === prior.subject);
    }
    const change = prior.kind === "event" ? { ...prior, ...times(value),
      conflicts: await eventConflicts(binding.source, string(binding.scope.calendarId), prior.event,
        times(value), AbortSignal.timeout(10000)) } : { ...prior, ...email(value) };
    const next = { ...preview, ref: randomUUID(), change };
    bindings.set(next, binding);
    return next;
  }

  async function execute(preview: GooglePreview, current: () => boolean, save: Save,
    beforeDispatch?: () => Promise<boolean>) {
    const binding = bindings.get(preview);
    bindings.delete(preview);
    if (binding && preview.change.kind === "mail" && preview.change.reply) {
      const { source, replyGrant } = binding;
      const change = preview.change;
      const target = change.reply!;
      const stale = () => save({ kind: "mail", at: Date.now(), state: "stale" });
      if (!current() || !replyGrant || !google) return false;
      const access = await google.replyAccess(source);
      if (!access || access.id !== replyGrant) return stale();
      const latest = await source.reads.thread(target.thread, AbortSignal.timeout(10000)).then(replyTarget).catch(() => undefined);
      if (!latest || !isDeepStrictEqual(target, latest)) return stale();
      if (beforeDispatch && !await beforeDispatch()) return false;
      const intent = createHash("sha256").update(JSON.stringify([source.subject, target, change.body])).digest("hex");
      const bodyHash = createHash("sha256").update(change.body).digest("hex");
      const receipt = { target, account: source.email, intent, bodyHash };
      if (!current() || !await save({ kind: "mail", at: Date.now(), state: "unverified", reply: receipt }, intent, source.grant)) return false;
      if (!current()) return false;
      const outcome = await dispatchReply(target, change.body, intent, access.request, async () => {}, source.email);
      if (current() && outcome !== "unconfirmed") {
        await save({ kind: "mail", at: Date.now(), state: outcome, reply: receipt }, intent);
      }
      return true;
    }
    const liveMove = preview.change.kind === "event" && !!google && !!binding?.moveGrant;
    if ((!provider || provider.mode !== "disposable") && !liveMove || !binding?.grant || !current()) return false;
    const { grant, scope, source, version, moveGrant } = binding;
    const { change } = preview;
    const signal = AbortSignal.timeout(5000);
    const stale = () => save({ kind: change.kind, at: Date.now(), state: "stale" });
    if (change.kind === "event") {
      const latest = await source.reads.event(string(scope.calendarId), change.event, signal).catch(() => undefined);
      if (!latest || !version || version !== latest.version || change.from !== latest.from ||
          change.until !== latest.until || change.title !== latest.title) return stale();
      const conflicts = await eventConflicts(source, string(scope.calendarId), change.event, change, signal).catch(() => undefined);
      if (!conflicts || !isDeepStrictEqual(conflicts, change.conflicts)) return stale();
    }
    const fresh = liveMove ? grant : await allowed(scope, signal);
    if (!fresh || fresh.id !== grant.id || grant.expiresAt <= Date.now()) return stale();
    if (beforeDispatch && !await beforeDispatch()) return false;
    const intent = change.kind === "mail" ? [change.to, change.subject, change.body] :
      [scope.calendarId, change.event, Date.parse(change.start), Date.parse(change.end)];
    const key = createHash("sha256").update(JSON.stringify([source.subject, change.kind, ...intent])).digest("hex");
    const dispatch: Dispatch = { key, grant, change, ...(version && { version }) };
    if (change.kind === "event" && google && moveGrant) {
      const access = await google.calendarMoveAccess(source);
      if (!access || access.id !== moveGrant || access.expiresAt <= Date.now()) return stale();
      const move = { intent: key, account: source.email, calendarId: string(scope.calendarId), event: change.event,
        start: change.start, end: change.end, version: version! };
      if (!current() || !await save({ kind: "event", at: Date.now(), state: "unverified", move }, key, source.grant)) return false;
      if (!current()) return false;
      if (signal.aborted || access.expiresAt <= Date.now()) {
        await save({ kind: "event", at: Date.now(), state: "stale", move }, key);
        return false;
      }
      try {
        const url = new URL("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(move.calendarId) +
          "/events/" + encodeURIComponent(change.event));
        url.searchParams.set("sendUpdates", change.notification);
        await access.request(url.href, signal, { method: "PATCH", headers: { "If-Match": version!, "Content-Type": "application/json" },
          body: JSON.stringify({ start: { dateTime: change.start, timeZone: change.startTimeZone },
            end: { dateTime: change.end, timeZone: change.endTimeZone } }) });
        const actual = await source.reads.event(move.calendarId, change.event, signal);
        if (current() && !signal.aborted && Date.parse(actual.from) === Date.parse(change.start) &&
            Date.parse(actual.until) === Date.parse(change.end)) {
          await save({ kind: "event", at: Date.now(), state: "verified", move }, key);
        }
      } catch (error) {
        if (typeof error === "object" && error !== null && "rejected" in error && error.rejected === true) {
          await save({ kind: "event", at: Date.now(), state: "stale", move }, key);
        }
      }
      return true;
    }
    // Persist uncertainty before dispatch. A crash or missing readback must never cause a blind retry.
    if (!provider || provider.mode !== "disposable") return false;
    if (!current() || !await save({ kind: change.kind, at: Date.now(), state: "unverified" }, key)) return false;
    if (!current() || signal.aborted || Math.min(grant.expiresAt, fresh.expiresAt) <= Date.now()) return false;
    try {
      await provider.apply(structuredClone(dispatch), signal);
      const actual = await provider.readBack(structuredClone(dispatch), signal);
      if (current() && !signal.aborted && isDeepStrictEqual(actual, change)) {
        await save({ kind: change.kind, at: Date.now(), state: "verified" }, key);
      }
    } catch { /* The unverified outcome is durable. */ }
    return true;
  }
  async function reconcile(receipt: GoogleReceipt, grants: string[]) {
    if (google && receipt.state === "unverified" && receipt.move && grants.length) {
      const move = receipt.move;
      const source = (await google.sources()).find(row => row.providerId === "google-calendar" && row.email === move.account &&
        row.grant && grants.includes(row.grant) && row.calendars.some(calendar => calendar.id === move.calendarId));
      if (!source) return false;
      const actual = await source.reads.event(move.calendarId, move.event, AbortSignal.timeout(10000)).catch(() => undefined);
      return !!actual && Date.parse(actual.from) === Date.parse(move.start) && Date.parse(actual.until) === Date.parse(move.end);
    }
    const reply = receipt.reply;
    if (!google || receipt.state !== "unverified" || !reply) return false;
    const source = (await google.sources()).find(row => row.providerId === "gmail" && row.email === reply.account &&
      row.grant && grants.includes(row.grant));
    const access = source && await google.replyAccess(source);
    if (!access) return false;
    return reconcileReply(reply.target, reply.bodyHash, reply.intent, access.request, reply.account).catch(() => false);
  }
  return { tools, revise, execute, reconcile };
}
