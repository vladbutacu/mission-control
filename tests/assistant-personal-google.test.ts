import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { googleTools } from "../src/assistant/personal/tools.ts";
import { googleReads } from "../src/connectors/google/reads.ts";
import { beginGoogle } from "../src/connectors/google/oauth.ts";
import { settings } from "./fixtures/assistant-personal.ts";

const client = { clientId: "desktop", clientSecret: "private-fixture" };
const mail = { gmail: true, calendar: false };
const redirect = "http://127.0.0.1:4333/callback";
const signal = new AbortController().signal;
const gmail = "https://www.googleapis.com/auth/gmail.readonly";
const calendar = "https://www.googleapis.com/auth/calendar.events.readonly";
const calendarList = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
const tokens = { scope: "openid https://www.googleapis.com/auth/userinfo.email " + gmail,
  access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600, token_type: "Bearer" };
const identity = { sub: "123", email: "fixture@example.test", email_verified: true };
const request = vi.fn<typeof fetch>();
afterEach(() => {
  vi.unstubAllGlobals();
  request.mockReset();
});

function stub(...values: unknown[]) {
  vi.stubGlobal("fetch", request);
  for (const value of values) request.mockResolvedValueOnce(Response.json(value));
}

it("binds the installed client to its PKCE challenge and selected source", async () => {
  stub(tokens, identity);
  const login = beginGoogle(client, mail, redirect);
  const url = new URL(login.url);
  expect(url.origin).toBe("https://accounts.google.com");
  expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual(["openid", "email", gmail].sort());
  expect(url.searchParams.get("state")).toBe(login.state);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.href).not.toContain(client.clientSecret);
  const grant = await login.exchange("one-time", signal);
  const body = request.mock.calls[0]![1]!.body as URLSearchParams;
  expect(body.get("client_secret")).toBe(client.clientSecret);
  expect(body.get("redirect_uri")).toBe(redirect);
  expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"))
    .toBe(url.searchParams.get("code_challenge"));
  expect(grant).toMatchObject({ subject: "123", email: identity.email, scopes: mail });
  await expect(grant.reads.events("id", "a", "b", undefined, undefined, signal)).rejects.toThrow(/denied/);
  await expect(grant.reads.calendars(signal)).rejects.toThrow(/denied/);
  expect(request).toHaveBeenCalledTimes(2);
});

it("asks for Calendar event write permission separately from Gmail and read-only Calendar consent", () => {
  const url = new URL(beginGoogle(client, { gmail: false, calendar: true, calendarWrite: true }, redirect).url);
  const scopes = url.searchParams.get("scope")!.split(" ");
  expect(scopes).toContain("https://www.googleapis.com/auth/calendar.events");
  expect(scopes).toContain("https://www.googleapis.com/auth/calendar.calendarlist.readonly");
  expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.send");
  expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.readonly");
});

it("clears Calendar write consent when the same account reconnects with read-only consent", async () => {
  const fixture = await settings();
  const accountId = await fixture.connect("google-calendar");
  await fixture.grantCalendarMove(accountId);
  expect((await fixture.state()).accounts[0]?.calendarMoveAccess).toBe("connected");
  expect(await fixture.connect("google-calendar")).toBe(accountId);
  expect((await fixture.state()).accounts[0]?.calendarMoveAccess).toBe("off");
});

it("uses the published desktop client ID and PKCE without a secret for sign-in and refresh", async () => {
  const clientId = "123-mission-control.apps.googleusercontent.com";
  stub({ ...tokens, expires_in: 1 }, identity, tokens, { messages: [] });
  const login = beginGoogle({ clientId }, mail, redirect);
  const url = new URL(login.url);
  expect(url.searchParams.get("client_id")).toBe(clientId);
  const grant = await login.exchange("one-time", signal);
  await grant.reads.searchMail("reference", undefined, signal);
  const exchange = request.mock.calls[0]![1]!.body as URLSearchParams;
  const refresh = request.mock.calls[2]![1]!.body as URLSearchParams;
  expect(exchange.has("code_verifier")).toBe(true);
  expect(refresh.get("refresh_token")).toBe(tokens.refresh_token);
  for (const body of [exchange, refresh]) {
    expect(body.get("client_id")).toBe(clientId);
    expect(body.has("client_secret")).toBe(false);
  }
  grant.close();
});

function connect(scopes = mail) {
  return beginGoogle(client, scopes, redirect).exchange("code", signal);
}

it("rejects partial consent and unverified identity", async () => {
  stub(tokens, tokens, { ...identity, email_verified: false });
  await expect(connect({ gmail: true, calendar: true })).rejects.toThrow(/denied/);
  await expect(connect()).rejects.toThrow(/denied/);
  expect(request).toHaveBeenCalledTimes(3);
});

const headers = [{ name: "Subject", value: "Sample" }, { name: "From", value: "sender@example.test" }];
const msg = { id: "m1", threadId: "t1", snippet: "preview", payload: { headers } };

it("paginates Gmail with metadata and reads only nested inline text on demand", async () => {
  const part = (text: string) => ({ mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") } });
  stub(tokens, identity, { messages: [{ id: "m1" }], nextPageToken: "more" }, msg,
    { ...msg, payload: { headers, parts: [{ mimeType: "multipart/alternative", parts: [part("héllo"), { mimeType: "text/html" }] },
      { ...part("hidden"), filename: "attached.txt" }, part("end")] } });
  const { reads } = await connect();
  expect(await reads.searchMail("a & b", "prev", signal)).toMatchObject({
    messages: [{ id: "m1", subject: "Sample", snippet: "preview", from: "sender@example.test" }], nextPageToken: "more"
  });
  const url = new URL(String(request.mock.calls[2]![0]));
  expect(url.pathname).toBe("/gmail/v1/users/me/messages");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ q: "a & b", pageToken: "prev" });
  expect(String(request.mock.calls[3]![0])).toContain("/messages/m1?format=metadata");
  expect(await reads.readMail("m1", signal)).toMatchObject({ text: "héllo\nend" });
  expect(String(request.mock.calls[4]![0])).toContain("/messages/m1?format=full");
  await expect(reads.readMail("../send", signal)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(5);
  for (const [url, options] of request.mock.calls) {
    expect(options?.redirect).toBe("error");
    expect(String(url)).not.toMatch(/fixture/);
  }
});

it("lists readable calendars across pages and queries the chosen shared calendar with explicit offsets", async () => {
  const event = { id: "one", summary: "Lunch", start: { date: "2026-03-29" }, end: { date: "2026-03-30" } };
  const shared = "team+events#1@group.calendar.google.com";
  stub({ ...tokens, scope: [tokens.scope, calendar, calendarList].join(" ") }, identity,
    { items: [
      { id: identity.email, summary: "Mine", primary: true, accessRole: "owner" },
      { id: "busy", accessRole: "freeBusyReader" },
      { id: "gone", accessRole: "writer", deleted: true }
    ], nextPageToken: "more" },
    { items: [{ id: shared, summary: "Events", summaryOverride: "Team", accessRole: "reader" }] },
    { items: [event], timeZone: "Europe/Amsterdam", nextPageToken: "next" });
  const selection = { gmail: false, calendar: true };
  const grant = await connect(selection);
  selection.gmail = true;
  await expect(grant.reads.readMail("m1", signal)).rejects.toThrow(/denied/);
  expect(await grant.reads.calendars(signal)).toEqual([
    { id: identity.email, label: "Mine", primary: true, writable: true },
    { id: shared, label: "Team", primary: false, writable: false }
  ]);
  const list = new URL(String(request.mock.calls[3]![0]));
  expect(list.pathname).toBe("/calendar/v3/users/me/calendarList");
  expect(list.searchParams.get("pageToken")).toBe("more");
  const from = "2026-03-29T00:00:00+01:00";
  const to = "2026-03-30T00:00:00+02:00";
  await expect(grant.reads.events(shared, "2026-03-29", to, "Lunch", "prior", signal)).rejects.toThrow();
  expect(await grant.reads.events(shared, from, to, "Lunch", "prior", signal)).toMatchObject({
    events: [event], nextPageToken: "next", timeZone: "Europe/Amsterdam"
  });
  const url = new URL(String(request.mock.calls[4]![0]));
  expect(url.pathname).toBe("/calendar/v3/calendars/team%2Bevents%231%40group.calendar.google.com/events");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    timeMin: from, timeMax: to, q: "Lunch", pageToken: "prior", singleEvents: "true"
  });
});

it.each([1, 3600])("fences an in-flight refresh or read on close, lifetime %i", async expires_in => {
  stub({ ...tokens, expires_in }, identity);
  const grant = await connect();
  let resolve!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = grant.reads.searchMail("a", undefined, signal);
  await vi.waitFor(() => expect(resolve).toBeDefined());
  grant.close();
  resolve(Response.json(expires_in === 1 ? tokens : { messages: [] }));
  await expect(pending).rejects.toThrow();
  await expect(grant.reads.readMail("x", signal)).rejects.toThrow(/denied/);
  expect(request).toHaveBeenCalledTimes(3);
});

it("refreshes in memory, hides failures and posts revocation before dropping access", async () => {
  stub({ ...tokens, expires_in: 1 }, identity, { ...tokens, access_token: "second" }, {});
  const grant = await connect();
  await grant.reads.searchMail("a", undefined, signal);
  expect(request.mock.calls[3]![1]?.headers).toMatchObject({ Authorization: "Bearer second" });
  request.mockRejectedValueOnce(Error("private-fixture"));
  await expect(grant.reads.readMail("x", signal)).rejects.toThrow(/^Google unavailable$/);
  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(grant.reads.readMail("x", signal)).rejects.toThrow(/denied/);
  request.mockResolvedValueOnce(new Response());
  await grant.revoke(signal);
  const [url, opts] = request.mock.calls.at(-1)!;
  expect(String(url)).toBe("https://oauth2.googleapis.com/revoke");
  expect(String(opts?.body)).toBe("token=fixture-refresh");
  await expect(grant.reads.readMail("x", signal)).rejects.toThrow(/denied/);
});

it("reads HTML-only mail as inert text and prefers plain text among alternatives", async () => {
  const html = `<style>ignore</style><script>ignore</script><template>ignore</template>
    <p>Tea &amp; <strong>coffee</strong></p><div hidden>ignore</div>
    <img src="https://invalid.test/tracker"><a href="https://invalid.test/">RSVP</a><br>Friday`;
  const part = (mimeType: string, value: string) => ({ mimeType, body: { data: Buffer.from(value).toString("base64url") } });
  const rich = part("text/html", html);
  stub(tokens, identity,
    { ...msg, payload: { headers, parts: [{ parts: [rich] }, { ...rich, filename: "attached.html" }] } },
    { ...msg, payload: { headers, mimeType: "multipart/alternative", parts: [rich, part("text/plain", "Plain copy")] } });
  const { reads } = await connect();
  expect(await reads.readMail("m1", signal)).toMatchObject({ text: "Tea & coffee\nRSVP\nFriday" });
  expect(await reads.readMail("m1", signal)).toMatchObject({ text: "Plain copy" });
  expect(request).toHaveBeenCalledTimes(4);
});

it("keeps a name and a role in separate table cells along with the copy and reply headers", async () => {
  const html = "<table><tr><td>Robin</td><td>Coordinator</td></tr></table><p>Is the venue open?</p>";
  stub(tokens, identity, { ...msg, payload: { mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") },
    headers: [...headers, { name: "Cc", value: "guest@example.test" }, { name: "Reply-To", value: "team@example.test" }] } });
  const { reads } = await connect();
  expect(await reads.readMail("m1", signal)).toMatchObject({
    cc: "guest@example.test", replyTo: "team@example.test", text: "Robin\tCoordinator\nIs the venue open?",
  });
});

it("keeps independent inline sections and selects each alternative once", async () => {
  const part = (mimeType: string, value: string) => ({ mimeType, body: { data: Buffer.from(value).toString("base64url") } });
  stub(tokens, identity, { ...msg, payload: { headers, mimeType: "multipart/mixed", parts: [
    part("text/plain", "Travel plans"),
    part("text/html", "<p>Train at 09:00</p>"),
    { mimeType: "multipart/alternative", parts: [part("text/html", "<b>Copy</b>"), part("text/plain", "Track 1")] },
    { mimeType: "multipart/alternative", parts: [part("text/plain", " "), part("text/html", "<p>Seat 12</p>")] }
  ] } });
  const { reads } = await connect();
  expect(await reads.readMail("m1", signal)).toMatchObject({ text: "Travel plans\nTrain at 09:00\nTrack 1\nSeat 12" });
});

it("distinguishes accounts when both can read the same shared calendar", async () => {
  const calls: string[] = [];
  const calendars = [{ id: "studio@example.test", label: "Studio", primary: false }];
  const [events] = googleTools(["one", "two"].map(subject => ({
    subject, providerId: "google-calendar", calendars, email: subject + "@example.test",
    reads: googleReads({ gmail: false, calendar: true }, async () => { calls.push(subject); return {}; }),
  })));
  const input = { calendar: calendars[0]!.id, from: "2027-01-03T00:00:00Z", to: "2027-01-04T00:00:00Z" };
  await events!.execute({ ...input, account: "one@example.test" }, signal);
  await events!.execute({ ...input, account: "two@example.test" }, signal);
  expect(await events!.execute(input, signal)).toMatchObject({ results: [
    { calendar: input.calendar, account: "one@example.test" }, { calendar: input.calendar, account: "two@example.test" },
  ] });
  expect(() => events!.execute({ ...input, page: "next" }, signal)).toThrow();
  expect(() => events!.execute({ ...input, account: "one@example.test", calendar: "private" }, signal)).toThrow();
  expect(calls).toEqual(["one", "two", "one", "two"]);
});

it("finds a secondary calendar event without asking the user to select a calendar", async () => {
  const calendars = ["desk", "team"].map(id => ({ id, label: id, primary: id === "desk" }));
  const [events] = googleTools([{ subject: "one", email: identity.email, providerId: "google-calendar", calendars,
    reads: googleReads({ gmail: false, calendar: true }, async url =>
      url.pathname.endsWith("/team/events") ? { items: [{ id: "handover" }] } : {}) }]);
  const result = await events!.execute({ from: "2027-01-03T00:00:00Z", to: "2027-01-04T00:00:00Z" }, signal);
  expect(result).toMatchObject({ results: [
    { account: identity.email, calendar: "desk", events: [] },
    { account: identity.email, calendar: "team", events: [{ id: "handover" }] },
  ] });
  expect(events!.parameters["required"]).toEqual(["from", "to"]);
});

it("keeps mailbox results, continuations and exact message reads scoped when one mailbox fails", async () => {
  const sources = ["work", "home"].map(subject => {
    const reads = googleReads(mail, async () => { throw Error("No network"); });
    return { subject, email: subject + "@example.test", providerId: "gmail" as const, calendars: [],
      reads: { ...reads, searchMail: vi.fn(reads.searchMail), readMail: vi.fn(async () => ({ id: "x" })) } };
  });
  const work = sources[0]!;
  const home = sources[1]!;
  home.reads.searchMail.mockResolvedValueOnce({ messages: [{ id: "x" }], nextPageToken: "more" })
    .mockResolvedValueOnce({ messages: [] });
  const [search, read] = googleTools(sources);
  const query = "invoice";
  expect(await search!.execute({ query }, signal)).toEqual({
    results: [{ account: home.email, messages: [{ id: "x" }], nextPageToken: "more" }],
    unavailable: [{ account: work.email }],
  });
  expect(() => search!.execute({ query, page: "more" }, signal)).toThrow();
  expect(() => search!.execute({ query, account: "missing" }, signal)).toThrow();
  await search!.execute({ query, account: home.email, page: "more" }, signal);
  expect(home.reads.searchMail).toHaveBeenLastCalledWith(query, "more", signal);
  expect(work.reads.searchMail).toHaveBeenCalledTimes(1);
  expect(() => read!.execute({ id: "x" }, signal)).toThrow();
  await read!.execute({ account: home.email, id: "x" }, signal);
  expect(home.reads.readMail).toHaveBeenCalledWith("x", signal);
  expect(work.reads.readMail).not.toHaveBeenCalled();
});

it("preserves details only visible through a second shared grant and collapses identical events", async () => {
  const calendars = [{ id: "shared", label: "Team", primary: false }];
  const [events] = googleTools(["one", "two"].map(subject => ({
    subject, providerId: "google-calendar", calendars, email: subject + "@example.test",
    reads: googleReads({ gmail: false, calendar: true }, async () => ({
      items: [{ id: "shared-event", summary: "Workshop" }, ...(subject === "two" ? [{ id: "private", summary: "Prep" }] : [])],
    })),
  })));
  const result = await events!.execute({ from: "2027-01-03T00:00:00Z", to: "2027-01-04T00:00:00Z" }, signal);
  expect(result).toMatchObject({ results: [
    { account: "one@example.test", events: [{ id: "shared-event" }] },
    { account: "two@example.test", events: [{ id: "private", summary: "Prep" }] },
  ] });
});

it("retries saving rotated credentials before sending further reads", async () => {
  const { restoreGoogle } = await import("../src/connectors/google/oauth.ts");
  stub({ ...tokens, refresh_token: "replacement" }, { messages: [] });
  const rotated = vi.fn().mockRejectedValueOnce(Error("vault unavailable")).mockResolvedValue(undefined);
  const grant = restoreGoogle(client, mail, {
    email: identity.email, subject: identity.sub, tokens: { expires: 0, access: "expired", refresh: "original" },
  }, { rotated, denied: vi.fn() });
  await expect(grant.reads.searchMail("test", undefined, signal)).rejects.toThrow("vault unavailable");
  expect(request).toHaveBeenCalledTimes(1);
  await grant.reads.searchMail("test", undefined, signal);
  expect(rotated).toHaveBeenCalledTimes(2);
  expect(rotated.mock.calls[1]![0]).toMatchObject({ refresh: "replacement" });
  expect(request).toHaveBeenCalledTimes(2);
});

it("renews an expired pending rotation with the replacement refresh token", async () => {
  const { restoreGoogle } = await import("../src/connectors/google/oauth.ts");
  stub({ ...tokens, expires_in: 1, refresh_token: "replacement" },
    { ...tokens, refresh_token: "second", access_token: "current" }, { messages: [] });
  const rotated = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
  const grant = restoreGoogle(client, mail, {
    email: identity.email, subject: identity.sub, tokens: { expires: 0, access: "expired", refresh: "original" },
  }, { rotated, denied: vi.fn() });
  await expect(grant.reads.searchMail("test", undefined, signal)).rejects.toThrow("offline");
  await grant.reads.searchMail("test", undefined, signal);
  expect((request.mock.calls[1]![1]?.body as URLSearchParams)?.get("refresh_token")).toBe("replacement");
  expect(new Headers(request.mock.calls[2]![1]?.headers).get("Authorization")).toBe("Bearer current");
});
