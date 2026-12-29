import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { GoogleAccount, GoogleAttempt, GoogleCalendar, GoogleMonitoring, GoogleProvider, GoogleSettings } from "../../shared/google-connectors.ts";
import type { ConnectorVault } from "../vault/index.ts";
import { startLogin } from "./login.ts";
import { createGoogleDriveAuth } from "./drive-auth.ts";
import { restoreGoogle, type GoogleClient, type GoogleCredentials, type GoogleGrant } from "./oauth.ts";
import { requireGoogle, type GoogleReads } from "./reads.ts";
import { createMailboxVerification, type MailboxVerificationRecord } from "./mailbox-verification.ts";
import { createCalendarMoveAccess } from "./calendar-move.ts";

type Connection = Pick<GoogleAccount, "id" | "providerId" | "calendars"> & {
  credentials: GoogleCredentials;
  target?: string;
  paused?: "denied" | "confirm";
  monitor?: string;
  grant?: string;
  calendarKeys?: { id: string; key: string }[];
  reply?: { credentials: GoogleCredentials; id: string; expiresAt: number; verification?: MailboxVerificationRecord };
  calendarMove?: { credentials: GoogleCredentials; id: string; expiresAt: number };
};
type DriveConnection = { id: string; credentials: GoogleCredentials; paused?: "denied" };
type State = { client?: GoogleClient; clientId?: string; accounts: Connection[]; drive?: DriveConnection };
type Attempt = { result: GoogleAttempt; cancel?: () => void };
type Selection = { share: boolean; calendarIds?: string[]; target?: string; monitor?: boolean };
type Destination = NonNullable<GoogleSettings["sam"]> & {
  owner: string;
  changed(): void;
  monitoring(id: string): GoogleMonitoring;
};
export type GoogleSource = Pick<GoogleAccount, "providerId" | "calendars" | "email"> & {
  subject: string;
  monitor?: string;
  grant?: string;
  calendarKeys?: Connection["calendarKeys"];
  reads: GoogleReads;
};
export type GoogleConnectors = ReturnType<typeof createGoogleConnectors>;

function scopes(provider: GoogleProvider) {
  return { gmail: provider === "gmail", calendar: provider === "google-calendar" };
}

export function createGoogleConnectors(root: string, vault: ConnectorVault) {
  const clientId = process.env["HARNESS_GOOGLE_CLIENT_ID"]?.trim();
  const published = clientId?.endsWith(".apps.googleusercontent.com") ? { clientId } : undefined;
  const key = "google-" + createHash("sha256").update(resolve(root)).digest("hex");
  const sessions = new Map<string, GoogleGrant>();
  const replySessions = new Map<string, GoogleGrant>();
  const calendarMoveSessions = new Map<string, GoogleGrant>();
  const choices = new Map<string, GoogleCalendar[]>();
  const denied = new Set<string>();
  const attempts = new Map<string, Attempt>();
  let clientFile: GoogleClient | undefined;
  let sam: Destination | undefined;
  let loaded: Promise<State> | undefined;
  let writes = Promise.resolve();
  let stopped = false;

  function state() {
    requireGoogle(!stopped);
    loaded ??= vault.get(key).then(saved => {
      if (!saved) return { accounts: [] };
      const data: State = JSON.parse(saved.accessToken);
      requireGoogle(Array.isArray(data.accounts));
      return data;
    }).catch(error => { loaded = undefined; throw error; });
    return loaded;
  }

  function client(data: State): GoogleClient | undefined {
    const value = data.client ?? clientFile ?? published;
    return !data.clientId || data.clientId === value?.clientId ? value : undefined;
  }

  // Sign-in callbacks and Settings changes can arrive while a token is rotating.
  function update(change: (next: State) => void, committed?: () => void) {
    const next = writes.then(async () => {
      const current = await state();
      const data = structuredClone(current);
      change(data);
      await vault.set(key, { accessToken: JSON.stringify(data), tokenType: "google-oauth" });
      loaded = Promise.resolve(data);
      committed?.();
    });
    writes = next.catch(() => {});
    return next;
  }

  function lookup(data: State, id: string) {
    const account = data.accounts.find(row => row.id === id);
    requireGoogle(account);
    return account;
  }

  function canReplaceClient(data: State) {
    return !!data.client && !data.accounts.length;
  }

  function active(row: Connection) {
    return !!sam && row.target === sam.owner && !row.paused && !denied.has(row.id);
  }

  function drop(id: string) {
    sessions.get(id)?.close();
    sessions.delete(id);
    replySessions.get(id)?.close();
    replySessions.delete(id);
    calendarMoveSessions.get(id)?.close();
    calendarMoveSessions.delete(id);
    denied.delete(id);
    choices.delete(id);
  }

  const driveAuth = createGoogleDriveAuth({
    client: async () => client(await state()),
    connection: async () => (await state()).drive,
    update: (change, committed) => update(data => {
      const next = change(data.drive);
      if (next) {
        data.drive = next;
        const selected = client(data);
        if (selected) data.clientId = selected.clientId;
      }
      else delete data.drive;
    }, committed),
    attempts,
    stopped: () => stopped,
    changed: () => sam?.changed(),
  });

  function session(data: State, row: Connection) {
    const { id } = row;
    const existing = sessions.get(id);
    if (existing) return existing;
    const config = client(data);
    requireGoogle(config);
    const grant = restoreGoogle(config, scopes(row.providerId), row.credentials, {
      rotated: tokens => update(next => {
        requireGoogle(sessions.get(id) === grant);
        lookup(next, id).credentials.tokens = tokens;
      }),
      async denied() {
        if (sessions.get(id) !== grant) return;
        denied.add(id);
        sam?.changed();
        await update(next => {
          requireGoogle(sessions.get(id) === grant);
          lookup(next, id).paused = "denied";
        });
      },
    });
    sessions.set(id, grant);
    return grant;
  }

  async function connect(providerId: GoogleProvider) {
    const config = client(await state());
    requireGoogle(config && !stopped);
    const id = randomUUID();
    const login = await startLogin(config, scopes(providerId), async grant => {
      const attempt = attempts.get(id);
      if (!attempt || attempt.result.status !== "pending") throw Error("Sign-in ended");
      if (!grant) {
        attempt.result = { status: "failed" };
        return;
      }
      const credentials = grant.credentials();
      let accountId: string = randomUUID();
      let reset = false;
      try {
        await update(next => {
          const selected = client(next);
          requireGoogle(attempt.result.status === "pending" && selected?.clientId === config.clientId &&
            selected.clientSecret === config.clientSecret);
          delete attempt.cancel;
          const existing = next.accounts.find(row =>
            row.providerId === providerId && row.credentials.subject === credentials.subject);
          if (existing) {
            accountId = existing.id;
            reset = active(existing);
            existing.credentials = credentials;
            existing.paused = "confirm";
            delete existing.monitor;
            delete existing.calendarKeys;
            delete existing.reply;
            delete existing.calendarMove;
          } else {
            next.accounts.push({ id: accountId, providerId, credentials, calendars: [] });
          }
          next.clientId = config.clientId;
        }, () => {
          drop(accountId);
          if (reset) sam?.changed();
          attempt.result = { status: "connected", accountId };
        });
      } catch {
        if (attempt.result.status === "pending") attempt.result = { status: "failed" };
        throw Error("Account could not be saved");
      }
    });
    if (stopped) {
      login.cancel();
      throw Error("Sign-in ended");
    }
    const timer = setTimeout(() => attempts.delete(id), 10 * 60_000);
    timer.unref();
    attempts.set(id, { result: { status: "pending" }, cancel: login.cancel });
    return { id, url: login.url };
  }

  async function connectReply(accountId: string) {
    const data = await state();
    const row = lookup(data, accountId);
    const config = client(data);
    requireGoogle(row.providerId === "gmail" && config && !stopped);
    const subject = row.credentials.subject;
    const id = randomUUID();
    const login = await startLogin(config, { gmail: true, calendar: false, send: true }, async grant => {
      const attempt = attempts.get(id);
      if (!attempt || attempt.result.status !== "pending") throw Error("Sign-in ended");
      if (!grant) { attempt.result = { status: "failed" }; return; }
      const credentials = grant.credentials();
      try {
        await update(next => {
          const selected = client(next);
          const current = lookup(next, accountId);
          requireGoogle(attempt.result.status === "pending" && selected?.clientId === config.clientId &&
            selected.clientSecret === config.clientSecret && current.providerId === "gmail" &&
            current.credentials.subject === subject && credentials.subject === subject &&
            credentials.email === current.credentials.email);
          current.reply = { credentials, id: randomUUID(), expiresAt: Date.now() + 30 * 86400000 };
          delete attempt.cancel;
        }, () => {
          replySessions.get(accountId)?.close();
          replySessions.delete(accountId);
          attempt.result = { status: "connected", accountId };
        });
      } catch {
        if (attempt.result.status === "pending") attempt.result = { status: "failed" };
        throw Error("Reply access could not be saved");
      }
    });
    if (stopped) { login.cancel(); throw Error("Sign-in ended"); }
    const timer = setTimeout(() => attempts.delete(id), 10 * 60_000);
    timer.unref();
    attempts.set(id, { result: { status: "pending" }, cancel: login.cancel });
    return { id, url: login.url };
  }

  async function revokeReply(accountId: string) {
    await update(data => { delete lookup(data, accountId).reply; }, () => {
      replySessions.get(accountId)?.close();
      replySessions.delete(accountId);
      sam?.changed();
    });
  }

  async function replyGrant(accountId: string, source?: GoogleSource) {
    const data = await state();
    const row = data.accounts.find(item => item.id === accountId && item.providerId === "gmail" &&
      (!source || item.credentials.subject === source.subject && item.credentials.email === source.email && active(item) &&
        item.reply?.verification?.state === "verified" && (item.grant ?? item.id) === source.grant));
    const config = client(data);
    if (!row?.reply || !config || row.reply.expiresAt <= Date.now()) return;
    const reply = row.reply;
    let grant = replySessions.get(accountId);
    if (!grant) {
      const restored = restoreGoogle(config, { gmail: true, calendar: false, send: true }, reply.credentials, {
        rotated: tokens => update(next => {
          const current = lookup(next, accountId).reply;
          requireGoogle(current?.id === reply.id);
          current.credentials.tokens = tokens;
        }),
        denied: () => revokeReply(accountId),
      });
      replySessions.set(accountId, restored);
      grant = restored;
    }
    const session = grant;
    async function request(url: string, options?: RequestInit) {
      const current = lookup(await state(), accountId);
      requireGoogle((!source || active(current) && current.reply?.verification?.state === "verified") &&
        current.reply?.id === reply.id && current.reply.expiresAt > Date.now() &&
        (!source || (current.grant ?? current.id) === source.grant) && replySessions.get(accountId) === session);
      return session.gmailRequest(url, AbortSignal.timeout(15000), options);
    }
    return { id: reply.id, expiresAt: reply.expiresAt, request, thread: session.reads.thread, reads: session.reads };
  }

  async function replyAccess(source: GoogleSource) {
    const data = await state();
    const row = data.accounts.find(item => item.providerId === "gmail" && item.credentials.subject === source.subject &&
      item.credentials.email === source.email && active(item) && (item.grant ?? item.id) === source.grant);
    if (!row?.reply || row.reply.verification?.state !== "verified") return;
    return replyGrant(row.id, source);
  }

  const mailboxVerification = createMailboxVerification({
    inspect: async accountId => {
      const row = lookup(await state(), accountId);
      requireGoogle(row.providerId === "gmail" && row.reply && row.reply.expiresAt > Date.now());
      const mail = await replyGrant(accountId);
      requireGoogle(mail?.id === row.reply.id);
      return { account: { email: row.credentials.email, grantId: row.reply.id, expiresAt: row.reply.expiresAt,
        ...(row.reply.verification && { verification: row.reply.verification }) }, mail };
    },
    save: (accountId, grantId, expectedIntent, value) => update(next => {
      const current = lookup(next, accountId).reply;
      requireGoogle(current?.id === grantId && current.expiresAt > Date.now() &&
        current.verification?.intent === expectedIntent);
      if (value) current.verification = value;
      else delete current.verification;
    }),
  });
  const verifyMailbox = mailboxVerification.verify;
  const calendarMove = createCalendarMoveAccess({ state, lookup, client, update, active, attempts,
    sessions: calendarMoveSessions, stopped: () => stopped });

  async function calendars(id: string) {
    const data = await state();
    const row = lookup(data, id);
    requireGoogle(row.providerId === "google-calendar");
    const grant = session(data, row);
    const list = await grant.reads.calendars(AbortSignal.timeout(30_000));
    requireGoogle(sessions.get(id) === grant);
    choices.set(id, list);
    return list;
  }

  function select(id: string, { share, target, calendarIds, monitor }: Selection) {
    let reset = false;
    return update(data => {
      const row = lookup(data, id);
      requireGoogle(monitor === undefined || (typeof monitor === "boolean" && (!monitor || share)));
      const keep = active(row) && !!row.monitor;
      const unchanged = !!sam && row.target === sam.owner && (calendarIds ?? []).length === row.calendars.length &&
        row.calendars.every(calendar => calendarIds?.includes(calendar.id));
      reset = active(row) || share;
      if (row.providerId === "google-calendar") {
        requireGoogle(calendarIds && (!share || calendarIds.length) && new Set(calendarIds).size === calendarIds.length);
        const available = choices.get(id);
        row.calendars = calendarIds.map(value => {
          const selected = available?.find(calendar => calendar.id === value) ??
            (unchanged && !monitor && row.calendars.find(calendar => calendar.id === value));
          requireGoogle(selected);
          return selected;
        });
      } else requireGoogle(!calendarIds);
      if (share) {
        requireGoogle(sam && sam.id === target && client(data) && row.paused !== "denied" && !denied.has(id));
        delete row.paused;
        row.target = sam.owner;
        if (!unchanged) row.grant = randomUUID();
      } else {
        delete row.target;
        delete row.grant;
      }
      if (monitor) {
        if (!keep) row.monitor = randomUUID();
        if (row.providerId === "google-calendar") {
          const previous = keep ? row.calendarKeys : undefined;
          row.calendarKeys = row.calendars.map(({ id }) =>
            previous?.find(entry => entry.id === id) ?? { id, key: randomUUID() });
        }
      } else {
        delete row.monitor;
        delete row.calendarKeys;
      }
    }, () => { if (reset) sam?.changed(); });
  }

  async function disconnect(id: string) {
    let reset = false;
    let revoke: GoogleGrant | undefined;
    let sibling = false;
    await update(data => {
      const row = lookup(data, id);
      reset = active(row);
      data.accounts = data.accounts.filter(other => other !== row);
      // Google revocation can remove the other service's grant for this identity.
      sibling = data.accounts.some(other => other.credentials.subject === row.credentials.subject);
      const config = client(data);
      if (!sibling && config) revoke = restoreGoogle(config, scopes(row.providerId), row.credentials);
      if (!data.accounts.length) delete data.clientId;
    }, () => {
      drop(id);
      if (reset) sam?.changed();
    });
    if (sibling) return { revocation: "local" };
    if (!revoke) return { revocation: "unconfirmed" };
    try {
      await revoke.revoke(AbortSignal.timeout(5000));
      return { revocation: "revoked" };
    } catch {
      return { revocation: "unconfirmed" };
    }
  }

  return {
    connect, calendars, select, disconnect,
    driveConnect: driveAuth.connect, driveAccess: driveAuth.access, driveDisconnect: driveAuth.disconnect,
    configure(config: GoogleClient, replace = false) {
      return update(data => {
        requireGoogle(replace ? canReplaceClient(data) :
          !client(data) && (!data.clientId || data.clientId === config.clientId));
        data.client = config;
      });
    },
    connectReply, revokeReply, replyAccess, verifyMailbox,
    connectCalendarMove: calendarMove.connect, calendarMoveAccess: calendarMove.access, revokeCalendarMove: calendarMove.revoke,
    pending(id: string) {
      const attempt = attempts.get(id);
      requireGoogle(attempt);
      return attempt.result;
    },
    cancel(id: string) {
      const attempt = attempts.get(id);
      requireGoogle(attempt?.cancel && attempt.result.status === "pending");
      attempt.cancel();
      attempt.result = { status: "cancelled" };
    },
    attach(destination: Omit<Destination, "id">, config?: GoogleClient) {
      clientFile = config;
      sam = { ...destination, id: randomUUID() };
      return () => { sam = undefined; };
    },
    async settings(): Promise<GoogleSettings> {
      const data = await state();
      await driveAuth.access();
      const configured = !!client(data);
      const groups = new Map<string, string>();
      for (const row of data.accounts) {
        if (!groups.has(row.credentials.subject)) groups.set(row.credentials.subject, row.id);
      }
      return {
        configured,
        ...(canReplaceClient(data) && { canReplaceClient: true }),
        ...(sam && { sam: { id: sam.id, model: sam.model, destination: sam.destination } }),
        ...(data.drive && { drive: { connected: !!configured && driveAuth.connected(), email: data.drive.credentials.email,
          ...((data.drive.paused || !driveAuth.connected()) && { reconnect: true }) } }),
        accounts: data.accounts.map(row => ({
          id: row.id, group: groups.get(row.credentials.subject)!, providerId: row.providerId,
          email: row.credentials.email, calendars: row.calendars,
          shared: configured && active(row),
          ...(row.providerId === "gmail" && { replyAccess: row.reply && row.reply.expiresAt > Date.now() ? "connected" : "off",
            ...(row.reply && row.reply.expiresAt > Date.now() && { replyVerification: row.reply.verification?.state ?? "required" }) }),
          ...(row.providerId === "google-calendar" && { calendarMoveAccess: row.calendarMove && row.calendarMove.expiresAt > Date.now() ? "connected" : "off" }),
          ...(configured && active(row) && row.monitor && sam && { monitoring: sam.monitoring(row.monitor) }),
          ...((!configured || row.paused === "denied" || denied.has(row.id)) && { reconnect: true }),
        })),
      };
    },
    async sources(): Promise<GoogleSource[]> {
      const data = await state();
      if (!client(data)) return [];
      return data.accounts.filter(active).map(row => ({
        providerId: row.providerId, email: row.credentials.email, subject: row.credentials.subject,
        calendars: row.calendars, grant: row.grant ?? row.id, reads: session(data, row).reads,
        ...(row.monitor && { monitor: row.monitor, calendarKeys: row.calendarKeys }),
      }));
    },
    close() {
      stopped = true;
      for (const attempt of attempts.values()) attempt.cancel?.();
      attempts.clear();
      for (const id of new Set([...sessions.keys(), ...replySessions.keys(), ...calendarMoveSessions.keys()])) drop(id);
      driveAuth.close();
      sam = undefined;
    },
  };
}
