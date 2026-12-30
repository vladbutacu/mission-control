import { randomUUID } from "node:crypto";
import type { GoogleAttempt, GoogleProvider } from "../../shared/google-connectors.ts";
import { startLogin } from "./login.ts";
import { restoreGoogle, type GoogleClient, type GoogleCredentials, type GoogleGrant } from "./oauth.ts";
import { requireGoogle } from "./reads.ts";
import type { GoogleSource } from "./index.ts";

type CalendarMoveGrant = { credentials: GoogleCredentials; id: string; expiresAt: number };
type Account = { id: string; providerId: GoogleProvider; credentials: GoogleCredentials; grant?: string; target?: string;
  paused?: "denied" | "confirm"; calendarMove?: CalendarMoveGrant };
type State<C extends Account> = { accounts: C[] };
type Attempt = { result: GoogleAttempt; cancel?: () => void };
type MoveOptions<S extends State<C>, C extends Account> = {
  state(): Promise<S>;
  lookup(data: S, id: string): C;
  client(data: S): GoogleClient | undefined;
  update(change: (next: S) => void, committed?: () => void): Promise<void>;
  active(row: C): boolean;
  attempts: Map<string, Attempt>;
  sessions: Map<string, GoogleGrant>;
  stopped(): boolean;
};

export function createCalendarMoveAccess<S extends State<C>, C extends Account>(options: MoveOptions<S, C>) {
  async function connect(accountId: string) {
    const data = await options.state();
    const row = options.lookup(data, accountId);
    const config = options.client(data);
    requireGoogle(row.providerId === "google-calendar" && config && !options.stopped());
    const subject = row.credentials.subject;
    const id = randomUUID();
    const login = await startLogin(config, { gmail: false, calendar: true, calendarWrite: true }, async grant => {
      const attempt = options.attempts.get(id);
      if (!attempt || attempt.result.status !== "pending") throw Error("Sign-in ended");
      if (!grant) { attempt.result = { status: "failed" }; return; }
      const credentials = grant.credentials();
      try {
        await options.update(next => {
          const selected = options.client(next);
          const current = options.lookup(next, accountId);
          requireGoogle(attempt.result.status === "pending" && selected?.clientId === config.clientId &&
            selected.clientSecret === config.clientSecret && current.providerId === "google-calendar" &&
            current.credentials.subject === subject && credentials.subject === subject && credentials.email === current.credentials.email);
          current.calendarMove = { credentials, id: randomUUID(), expiresAt: Date.now() + 30 * 86400000 };
          delete attempt.cancel;
        }, () => {
          options.sessions.get(accountId)?.close();
          options.sessions.delete(accountId);
          attempt.result = { status: "connected", accountId };
        });
      } catch {
        if (attempt.result.status === "pending") attempt.result = { status: "failed" };
        throw Error("Calendar access could not be saved");
      }
    });
    if (options.stopped()) { login.cancel(); throw Error("Sign-in ended"); }
    const timer = setTimeout(() => options.attempts.delete(id), 10 * 60_000);
    timer.unref();
    options.attempts.set(id, { result: { status: "pending" }, cancel: login.cancel });
    return { id, url: login.url };
  }

  async function revoke(accountId: string) {
    await options.update(data => { delete options.lookup(data, accountId).calendarMove; }, () => {
      options.sessions.get(accountId)?.close();
      options.sessions.delete(accountId);
    });
  }

  async function access(source: GoogleSource) {
    const data = await options.state();
    const row = data.accounts.find(item => item.providerId === "google-calendar" && item.credentials.subject === source.subject &&
      item.credentials.email === source.email && options.active(item) && (item.grant ?? item.id) === source.grant);
    const config = options.client(data);
    if (!row || !row.calendarMove || !config || row.calendarMove.expiresAt <= Date.now()) return;
    const accountId = row.id;
    const saved = row.calendarMove;
    let grant = options.sessions.get(accountId);
    if (!grant) {
      const restored = restoreGoogle(config, { gmail: false, calendar: true, calendarWrite: true }, saved.credentials, {
        rotated: tokens => options.update(next => {
          const current = options.lookup(next, accountId).calendarMove;
          requireGoogle(current?.id === saved.id);
          current.credentials.tokens = tokens;
        }),
        denied: () => revoke(accountId),
      });
      options.sessions.set(accountId, restored);
      grant = restored;
    }
    const session = grant;
    async function request(url: string, signal: AbortSignal, requestOptions?: RequestInit) {
      const current = options.lookup(await options.state(), accountId);
      requireGoogle(options.active(current) && current.calendarMove?.id === saved.id && current.calendarMove.expiresAt > Date.now() &&
        (current.grant ?? current.id) === source.grant && options.sessions.get(accountId) === session);
      return session.calendarRequest(url, signal, requestOptions);
    }
    return { id: saved.id, expiresAt: saved.expiresAt, request };
  }
  return { connect, access, revoke };
}
