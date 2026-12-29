import { createHash, randomBytes } from "node:crypto";
import { googleReads, record, requireGoogle, string, type GoogleReads, type GoogleScopes } from "./reads.ts";

export type GoogleClient = { clientId: string; clientSecret?: string };
export type GoogleGrant = {
  subject: string;
  email: string;
  scopes: GoogleScopes;
  reads: GoogleReads;
  gmailRequest(url: string, signal: AbortSignal, options?: RequestInit): Promise<Record<string, unknown>>;
  driveRequest(url: URL, signal: AbortSignal, options?: RequestInit): Promise<Response>;
  calendarRequest(url: string, signal: AbortSignal, options?: RequestInit): Promise<Record<string, unknown>>;
  credentials(): GoogleCredentials;
  close(): void;
  revoke(signal: AbortSignal): Promise<void>;
};

function deny(): never {
  throw Error("Google denied");
}

async function request(url: URL | string, signal: AbortSignal, options: RequestInit, json = true) {
  let response: Response;
  try {
    signal.throwIfAborted();
    response = await fetch(url, { ...options, signal, redirect: "error", credentials: "omit" });
  } catch {
    throw Error("Google unavailable");
  }
  if ([400, 401, 403].includes(response.status)) throw Object.assign(Error("Google denied"), { status: response.status });
  if (!response.ok) {
    const status = response.status;
    const error = Object.assign(Error("Google unavailable"), { status });
    const retry = (status === 429 || status >= 500) ? response.headers.get("Retry-After") : null;
    if (retry) {
      const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      if (Number.isSafeInteger(delay) && delay >= 0) Object.assign(error, { retryAfterMs: delay });
    }
    throw error;
  }
  if (!json) return {};
  try {
    const data = record(await response.json());
    signal.throwIfAborted();
    return data;
  } catch {
    throw Error("Google unavailable");
  }
}

async function rawRequest(url: URL | string, signal: AbortSignal, options: RequestInit) {
  try {
    signal.throwIfAborted();
    const response = await fetch(url, { ...options, signal, redirect: "error", credentials: "omit" });
    if ([400, 401, 403, 404].includes(response.status)) {
      throw Object.assign(Error("Google denied"), { status: response.status });
    }
    if (!response.ok) throw Object.assign(Error("Google unavailable"), { status: response.status });
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (error instanceof Error && ["Google denied", "Google unavailable"].includes(error.message)) throw error;
    throw Error("Google unavailable");
  }
}

function bearer(token: string) {
  return { headers: { Authorization: "Bearer " + token } };
}

function fetchTokens(client: GoogleClient, required: string[]) {
  return async (params: Record<string, string>, signal: AbortSignal) => {
    const body = new URLSearchParams({ client_id: client.clientId, ...params });
    if (client.clientSecret) body.set("client_secret", client.clientSecret);
    const data = await request("https://oauth2.googleapis.com/token", signal, { method: "POST", body });
    if (params["grant_type"] === "authorization_code" || data["scope"] !== undefined) {
      if (typeof data["scope"] !== "string") deny();
      const granted = new Set(data["scope"].split(/\s+/));
      if (granted.has("https://www.googleapis.com/auth/userinfo.email")) granted.add("email");
      if (!required.every(scope => granted.has(scope))) deny();
    }
    const lifetime = data["expires_in"];
    requireGoogle(typeof lifetime === "number" && Number.isSafeInteger(lifetime) && lifetime > 0);
    requireGoogle(data["token_type"] === "Bearer");
    return { access: string(data["access_token"]), expires: Date.now() + lifetime * 1000,
      refresh: data["refresh_token"] === undefined ? undefined : string(data["refresh_token"]) };
  };
}

type Exchange = ReturnType<typeof fetchTokens>;
type Tokens = Awaited<ReturnType<Exchange>>;
export type GoogleCredentials = { subject: string; email: string; tokens: Tokens };
type Lifecycle = { rotated(tokens: Tokens): Promise<void>; denied(): Promise<void> };

function session(scopes: GoogleScopes, exchange: Exchange, { tokens: initial, subject, email }: GoogleCredentials,
  lifecycle?: Lifecycle): GoogleGrant {
  const life = new AbortController();
  let tokens: Tokens | undefined = initial;
  let refreshing: Promise<void> | undefined;
  let pending: Tokens | undefined;
  function close() {
    tokens = undefined;
    pending = undefined;
    life.abort();
  }
  async function renew(refresh: string, signal: AbortSignal) {
    if (pending) {
      const saved = pending;
      await lifecycle?.rotated(saved);
      if (!tokens) deny();
      tokens = saved;
      pending = undefined;
      if (saved.expires > Date.now() + 30_000) return;
      if (!saved.refresh || signal.aborted) deny();
      refresh = saved.refresh;
    }
    const updated = await exchange({ grant_type: "refresh_token", refresh_token: refresh }, signal).catch(async error => {
      if (error instanceof Error && error.message === "Google denied") await lifecycle?.denied();
      throw error;
    });
    if (!tokens || signal.aborted) deny();
    const next = { ...updated, refresh: updated.refresh ?? refresh };
    if (next.refresh !== refresh) {
      pending = next;
      await lifecycle?.rotated(next);
      if (!tokens) deny();
      pending = undefined;
    }
    tokens = next;
  }
  async function authenticated(url: URL | string, caller: AbortSignal, options: RequestInit = {}) {
    if (!tokens) deny();
    const signal = AbortSignal.any([caller, life.signal]);
    if (pending || tokens.expires <= Date.now() + 30_000) {
      if (!tokens.refresh) {
        await lifecycle?.denied();
        deny();
      }
      refreshing ??= renew(tokens.refresh, signal).finally(() => { refreshing = undefined; });
      await refreshing;
    }
    if (!tokens || signal.aborted) deny();
    const data = await request(url, signal, { ...options, headers: { ...options.headers, ...bearer(tokens.access).headers } });
    if (life.signal.aborted) deny();
    return data;
  }
  async function authenticatedRaw(url: URL | string, caller: AbortSignal, options: RequestInit = {}) {
    if (!tokens) deny();
    const signal = AbortSignal.any([caller, life.signal]);
    if (pending || tokens.expires <= Date.now() + 30_000) {
      if (!tokens.refresh) {
        await lifecycle?.denied();
        deny();
      }
      refreshing ??= renew(tokens.refresh, signal).finally(() => { refreshing = undefined; });
      await refreshing;
    }
    if (!tokens || signal.aborted) deny();
    const response = await rawRequest(url, signal, { ...options, headers: { ...options.headers, ...bearer(tokens.access).headers } });
    if (life.signal.aborted) deny();
    return response;
  }
  const reads = googleReads(scopes, (url, caller) => authenticated(url, caller), email);
  return {
    subject, email, scopes, reads, close,
    async gmailRequest(url, signal, options) {
      requireGoogle(scopes.send);
      const parsed = new URL(url);
      requireGoogle(parsed.origin === "https://gmail.googleapis.com" &&
        /^\/gmail\/v1\/users\/me\/(?:messages(?:\/[a-zA-Z0-9_-]+|\/send)?|threads\/[a-zA-Z0-9_-]+)$/.test(parsed.pathname) &&
        (!options?.method || options.method === "GET" || (options.method === "POST" && parsed.pathname.endsWith("/messages/send"))));
      try { return await authenticated(url, signal, options); }
      catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        if (typeof status === "number" && [400, 401, 403, 404].includes(status)) throw Object.assign(Error("Google rejected request"), { rejected: true });
        throw Error("Google unavailable");
      }
    },
    async driveRequest(url, signal, options) {
      requireGoogle(scopes.drive);
      const parsed = new URL(url);
      requireGoogle(parsed.origin === "https://www.googleapis.com" &&
        (/^\/drive\/v3\/files\/[a-zA-Z0-9_-]+(?:\/export)?$/.test(parsed.pathname) ||
          (parsed.pathname === "/drive/v3/files" && parsed.searchParams.get("fields") === "files(id)" && parsed.searchParams.get("pageSize") === "1")) &&
        (!options?.method || options.method === "GET"));
      try { return await authenticatedRaw(parsed, signal, options); }
      catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        if (typeof status === "number" && [400, 401, 403, 404].includes(status)) throw Object.assign(Error("Google rejected request"), { rejected: true });
        throw Error("Google unavailable");
      }
    },
    async calendarRequest(url, signal, options = {}) {
      requireGoogle(scopes.calendarWrite);
      const parsed = new URL(url);
      requireGoogle(parsed.origin === "https://www.googleapis.com" &&
        /^\/calendar\/v3\/calendars\/[^/]+\/events\/[a-zA-Z0-9_-]+$/.test(parsed.pathname) &&
        (!options.method || options.method === "GET" || options.method === "PATCH"));
      try { return await authenticated(parsed, signal, options); }
      catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        if (typeof status === "number" && [400, 401, 403, 404, 412].includes(status)) {
          throw Object.assign(Error("Google rejected request"), { rejected: true, status });
        }
        throw Error("Google unavailable");
      }
    },
    credentials() {
      if (!tokens) deny();
      return { subject, email, tokens };
    },
    async revoke(signal) {
      if (!tokens) deny();
      const body = new URLSearchParams({ token: tokens.refresh ?? tokens.access });
      close();
      await request("https://oauth2.googleapis.com/revoke", signal, { method: "POST", body }, false);
    }
  };
}

function permissions(scopes: GoogleScopes) {
  if (!scopes.gmail && !scopes.calendar && !scopes.drive) deny();
  const required = ["openid", "email"];
  if (scopes.gmail) required.push("https://www.googleapis.com/auth/gmail.readonly");
  if (scopes.send) { requireGoogle(scopes.gmail); required.push("https://www.googleapis.com/auth/gmail.send"); }
  if (scopes.calendar) required.push("https://www.googleapis.com/auth/calendar.calendarlist.readonly");
  if (scopes.calendarWrite) {
    requireGoogle(scopes.calendar);
    required.push("https://www.googleapis.com/auth/calendar.events");
  } else if (scopes.calendar) required.push("https://www.googleapis.com/auth/calendar.events.readonly");
  if (scopes.drive) required.push("https://www.googleapis.com/auth/drive.file");
  return required;
}

export function restoreGoogle(client: GoogleClient, scopes: GoogleScopes, credentials: GoogleCredentials,
  lifecycle?: Lifecycle) {
  return session(scopes, fetchTokens(client, permissions(scopes)), credentials, lifecycle);
}

export function beginGoogle(client: GoogleClient, selected: GoogleScopes, redirectUri: string) {
  const scopes = Object.freeze({ ...selected });
  const required = permissions(scopes);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: client.clientId, redirect_uri: redirectUri, response_type: "code", scope: required.join(" "),
    access_type: "offline", prompt: "select_account consent", state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url")
  }).toString();
  const exchange = fetchTokens({ ...client }, required);
  let used = false;
  return {
    url: url.href, state,
    async exchange(code: string, signal: AbortSignal): Promise<GoogleGrant> {
      if (used || !code) deny();
      used = true;
      const tokens = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier,
        redirect_uri: redirectUri }, signal);
      const profile = await request("https://openidconnect.googleapis.com/v1/userinfo", signal, bearer(tokens.access));
      if (profile["email_verified"] !== true) deny();
      return session(scopes, exchange, { tokens, subject: string(profile["sub"]), email: string(profile["email"]) });
    }
  };
}
