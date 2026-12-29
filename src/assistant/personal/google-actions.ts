import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { GoogleConnectors, GoogleSource } from "../../connectors/google/index.ts";
import { dispatchReply, replyTarget, verifyReply } from "../../connectors/google/gmail-reply.ts";
import { record, requireGoogle, string } from "../../connectors/google/reads.ts";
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

type Binding = { source: GoogleSource; scope: Scope; grant?: WriteGrant; version?: string; replyGrant?: string };
type Save = (receipt: GoogleReceipt, key?: string) => Promise<boolean>;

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
    requireGoogle(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(time));
  }
  requireGoogle(Date.parse(start) < Date.parse(end));
  return { start, end };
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
    const grant = await allowed(scope, signal);
    const preview: GooglePreview = { ref: randomUUID(), kind: "google", change, allowed: !!grant };
    bindings.set(preview, { source, scope, ...(grant && { grant }), ...(version && { version }) });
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
        const event = string(args["event"]);
        const { version, ...original } = await source.reads.event(id, event, signal);
        const change: GoogleChangeDraft = { kind: "event", account: source.email, calendar: calendar.label,
          event, ...original, ...times(args) };
        return submit(await prepare(source, change, signal, id, version));
      }));
    return result;
  }

  function revise(preview: GooglePreview, raw: string) {
    const binding = bindings.get(preview);
    requireGoogle(binding);
    const value = record(JSON.parse(raw));
    const prior = preview.change;
    const fields = prior.kind === "mail" ? email(value) : times(value);
    requireGoogle(Object.keys(value).length === Object.keys(fields).length);
    if (prior.kind === "mail" && prior.reply) {
      requireGoogle("to" in fields && fields.to === prior.to && fields.subject === prior.subject);
    }
    const next = { ...preview, ref: randomUUID(), change: { ...prior, ...fields } };
    bindings.set(next, binding);
    return next;
  }

  async function execute(preview: GooglePreview, current: () => boolean, save: Save) {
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
      const intent = createHash("sha256").update(JSON.stringify([source.subject, target, change.body])).digest("hex");
      const bodyHash = createHash("sha256").update(change.body).digest("hex");
      const receipt = { target, account: source.email, intent, bodyHash };
      if (!current() || !await save({ kind: "mail", at: Date.now(), state: "unverified", reply: receipt }, intent)) return false;
      if (!current()) return false;
      const outcome = await dispatchReply(target, change.body, intent, access.request, async () => {}, source.email);
      if (current() && outcome !== "unconfirmed") {
        await save({ kind: "mail", at: Date.now(), state: outcome, reply: receipt }, intent);
      }
      return true;
    }
    if (!provider || provider.mode !== "disposable" || !binding?.grant || !current()) return false;
    const { grant, scope, source, version } = binding;
    const { change } = preview;
    const signal = AbortSignal.timeout(5000);
    const stale = () => save({ kind: change.kind, at: Date.now(), state: "stale" });
    if (change.kind === "event") {
      const latest = await source.reads.event(string(scope.calendarId), change.event, signal).catch(() => undefined);
      if (!latest || !version || version !== latest.version || change.from !== latest.from ||
          change.until !== latest.until || change.title !== latest.title) return stale();
    }
    const fresh = await allowed(scope, signal);
    if (!fresh || fresh.id !== grant.id || grant.expiresAt <= Date.now()) return stale();
    const intent = change.kind === "mail" ? [change.to, change.subject, change.body] :
      [scope.calendarId, change.event, Date.parse(change.start), Date.parse(change.end)];
    const key = createHash("sha256").update(JSON.stringify([source.subject, change.kind, ...intent])).digest("hex");
    const dispatch: Dispatch = { key, grant, change, ...(version && { version }) };
    // Persist uncertainty before dispatch. A crash or missing readback must never cause a blind retry.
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
    const reply = receipt.reply;
    if (!google || receipt.state !== "unverified" || !reply) return false;
    const source = (await google.sources()).find(row => row.email === reply.account && row.grant && grants.includes(row.grant));
    const access = source && await google.replyAccess(source);
    if (!access) return false;
    const id = createHash("sha256").update(reply.intent).digest("hex") + "@mission-control.invalid";
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    url.searchParams.set("q", "rfc822msgid:" + id);
    const results = await access.request(url.href).catch(() => undefined);
    const messages = results?.["messages"];
    if (!Array.isArray(messages) || messages.length !== 1 || typeof messages[0]?.id !== "string") return false;
    return verifyReply(reply.target, reply.bodyHash, reply.intent, access.request, messages[0].id, true).catch(() => false);
  }
  return { tools, revise, execute, reconcile };
}
