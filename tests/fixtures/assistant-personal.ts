import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import request from "supertest";
import { createGoogleConnectors } from "../../src/connectors/google/index.ts";
import { MemoryConnectorVault } from "../../src/connectors/vault/memory.ts";
import { createServer } from "../../src/server/app.ts";
import type { GoogleProvider, GoogleSettings } from "../../src/shared/google-connectors.ts";
import type { GoogleEffects } from "../../src/assistant/personal/google-actions.ts";
import { startSam } from "../../src/assistant/personal/start.ts";
import { ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";

vi.mock("../../src/assistant/personal/desktop-reminder.ts", () => ({ desktopReminder: vi.fn().mockResolvedValue(false) }));

async function loopback(handle: RequestListener) {
  const server = createHttpServer(handle).listen(0, "127.0.0.1");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No address");
  return "http://127.0.0.1:" + address.port;
}

export async function setup(google?: ReturnType<typeof createGoogleConnectors>, script: object[] = [], effects?: GoogleEffects) {
  const root = await mkdtemp(join(tmpdir(), "mc-personal-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const requests: unknown[] = [];
  const dashboard = await loopback((req, res) => {
    res.writeHead(req.url === "/api/assistant/access/redeem" ? 204 : 403).end();
  });
  const baseUrl = await loopback(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: JSON.parse(body) });
    res.end(JSON.stringify({ choices: [{ message: await script.shift() ?? { role: "assistant", content: "Hello from here." } }] }));
  });
  const file = join(root, "sam.json");
  await writeFile(file, JSON.stringify({
    inference: { api: "openai-completions", model: "configured-model", baseUrl },
    dataDirectory: "history", timeZone: "Pacific/Auckland",
  }));
  let viewer = await startSam(file, undefined, google, effects);
  viewer.pairDashboard(dashboard);
  onTestFinished(() => viewer.stop());
  async function restart(key: string) {
    await viewer.stop();
    await writeFile(join(root, "secret"), key);
    await writeFile(file, JSON.stringify({
      inference: { api: "openai-completions", model: "configured-model", baseUrl, apiKeyFile: "secret" },
      dataDirectory: "history", timeZone: "Pacific/Auckland",
    }));
    viewer = await startSam(file, undefined, google, effects);
    viewer.pairDashboard(dashboard);
  }
  const post = (path: string, token: string, body?: unknown, headers?: Record<string, string>) =>
    fetch(viewer.origin + "/v1/" + path, { method: "POST",
      headers: { Origin: viewer.origin, Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
  async function enter() {
    const admitted = await post("session", randomBytes(32).toString("hex"));
    expect(admitted.status).toBe(200);
    const { token } = await admitted.json();
    let selected: Record<string, string> = {};
    return async (path: string, body?: unknown, headers?: Record<string, string>) => {
      const result = await post(path, token, body, path === "chat" ? { ...selected, ...headers } : headers);
      if (path === "inbox" && result.ok) {
        const { chat } = await result.clone().json();
        selected = { "X-Chat-Id": chat.id, "X-Revision": String(chat.revision), "X-Draft-Revision": String(chat.draftRevision) };
      }
      return result;
    };
  }
  return { requests, enter, baseUrl, restart, post };
}

function googleStub(failRevoke = false) {
  let arrivals = false;
  let version = "one";
  const calls: string[] = [];
  const local = globalThis.fetch;
  let scopes = "";
  let account = "one";
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    if (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)) return local(input, init);
    calls.push(url.hostname + url.pathname);
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") return Response.json({
      scope: scopes, refresh_token: "test-refresh-token", token_type: "Bearer", access_token: "test-access-token", expires_in: 3600,
    });
    if (url.hostname === "openidconnect.googleapis.com") {
      return Response.json({ email_verified: true, sub: account, email: account + "@example.test" });
    }
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/revoke") {
      return Response.json({}, { status: failRevoke ? 503 : 200 });
    }
    if (init.headers && new Headers(init.headers).get("Authorization") === "Bearer test-access-token") {
      if (arrivals && url.hostname === "gmail.googleapis.com") {
        if (url.pathname.endsWith("/profile")) return Response.json({ historyId: "100" });
        if (url.pathname.endsWith("/history")) {
          const history = url.searchParams.get("startHistoryId") === "100" ? [{ messagesAdded: [{ message: { id: "mail1" } }] }] : [];
          return Response.json({ historyId: "101", history });
        }
        if (url.pathname.endsWith("/messages/mail1") && url.searchParams.get("format") === "metadata") {
          return Response.json({ id: "mail1", threadId: "thread1", historyId: "101", labelIds: ["INBOX"],
            payload: { headers: [{ name: "Subject", value: "Nieuwe locatie" }] } });
        }
      }
      if (url.hostname === "gmail.googleapis.com" && url.pathname.endsWith("/messages")) {
        return Response.json({ messages: [{ id: "mail1" }] });
      }
      if (url.hostname === "gmail.googleapis.com" && url.pathname.endsWith("/messages/mail1")) {
        const data = Buffer.from("De workshop is verplaatst naar de bibliotheek.").toString("base64url");
        return Response.json({ id: "mail1", threadId: "thread1", payload: { mimeType: "text/plain", body: { data } } });
      }
      if (url.hostname === "www.googleapis.com" && url.pathname.endsWith("/team%40group.calendar.google.com/events/event1")) {
        return Response.json({ id: "event1", etag: version, status: "confirmed", summary: "Studio",
          start: { dateTime: "2027-01-03T11:00:00+13:00" }, end: { dateTime: "2027-01-03T12:00:00+13:00" } });
      }
      if (url.hostname === "www.googleapis.com" && url.pathname.endsWith("/users/me/calendarList")) {
        return Response.json({ items: [
          { id: account + "@example.test", summary: "Private", accessRole: "owner", primary: true },
          { id: sharedId, summary: "Workshops", accessRole: "writer", timeZone: "Pacific/Auckland" },
        ] });
      }
      if (url.hostname === "www.googleapis.com" && url.pathname.endsWith("/team%40group.calendar.google.com/events")) {
        return Response.json({ timeZone: "Pacific/Auckland", items: [{ id: "event1", summary: "Workshop at 11" }] });
      }
    }
    throw Error("Unexpected request");
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return { calls, changeEvent() { version = "two"; }, arrivals() { arrivals = true; }, select(scope: string, id: string) { scopes = scope; account = id; } };
}

export function tool(name: string, args: object) {
  return { role: "assistant", tool_calls: [{ type: "function", id: "call-" + name,
    function: { name, arguments: JSON.stringify(args) } }] };
}

export const sharedId = "team@group.calendar.google.com";
export const headers = (context: string) => ({ "X-Sam-Context": context });

export async function settings(script: object[] = [], failRevoke = false, effects?: GoogleEffects) {
  const stub = googleStub(failRevoke);
  const root = await mkdtemp(join(tmpdir(), "mc-personal-connectors-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  await ensureHarnessRepository(root);
  const vault = new MemoryConnectorVault();
  const google = createGoogleConnectors(root, vault);
  onTestFinished(() => google.close());
  const attach = vi.spyOn(google, "attach");
  const viewer = await setup(google, script, effects);
  const api = request(createServer({ root, vault, google, testMode: true }));
  const base = "/api/connectors/google";
  const origin = { Host: "127.0.0.1:6789", Origin: "http://127.0.0.1:6789" };
  await api.post(base + "/client").set(origin).send({
    installed: { client_id: "example-client", client_secret: "test-client-secret" },
  }).expect(204);
  const state = async (): Promise<GoogleSettings> => (await api.get(base).set(origin).expect(200)).body;

  async function begin(provider: GoogleProvider, account = "one") {
    const { body } = await api.post(base + "/" + provider + "/connect").set(origin).send({}).expect(200);
    const target = new URL(body.url);
    const callback = new URL(target.searchParams.get("redirect_uri")!);
    expect(callback.hostname).toBe("127.0.0.1");
    const scope = target.searchParams.get("scope")!;
    expect(scope.includes("gmail.readonly")).toBe(provider === "gmail");
    expect(scope.includes("calendar.events.readonly")).toBe(provider === "google-calendar");
    expect(scope.includes("calendar.calendarlist.readonly")).toBe(provider === "google-calendar");
    stub.select(scope, account);
    callback.searchParams.set("code", "test-code");
    callback.searchParams.set("state", "unmatched");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state", target.searchParams.get("state")!);
    const pending = base + "/pending/" + body.id;
    return { callback, pending };
  }

  async function connect(provider: GoogleProvider, account = "one"): Promise<string> {
    const { callback, pending } = await begin(provider, account);
    expect((await fetch(callback)).status).toBe(200);
    const { body } = await api.get(pending).set(origin).expect(200);
    expect(body).toMatchObject({ status: "connected", accountId: expect.any(String) });
    return body.accountId;
  }

  async function grantCalendarMove(accountId: string, subject = "one") {
    const { body } = await api.post(accountPath(accountId) + "/calendar-move").set(origin).send({}).expect(200);
    const target = new URL(body.url);
    const scope = target.searchParams.get("scope")!;
    expect(scope.split(" ")).toContain("https://www.googleapis.com/auth/calendar.events");
    expect(scope).not.toContain("gmail.");
    stub.select(scope, subject);
    const callback = new URL(target.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "test-code");
    callback.searchParams.set("state", target.searchParams.get("state")!);
    expect((await fetch(callback)).status).toBe(200);
    await api.get(base + "/pending/" + body.id).set(origin).expect(200).expect(({ body: result }) => {
      expect(result).toMatchObject({ status: "connected", accountId });
    });
  }

  const accountPath = (id: string) => base + "/accounts/" + id;
  const calendars = (id: string) => api.get(accountPath(id) + "/calendars").set(origin).expect(200);
  const disconnect = (id: string) => api.delete(accountPath(id)).set(origin).expect(200);
  async function share(id: string, calendarIds?: string[]) {
    const { sam } = await state();
    await api.patch(accountPath(id)).set(origin).send({ share: true, target: sam!.id, calendarIds }).expect(204);
  }
  return { ...viewer, google, changeEvent: stub.changeEvent, arrivals: stub.arrivals, begin, connect, grantCalendarMove, share, calendars, disconnect, calls: stub.calls, api, origin,
    state, accountPath, destination: attach.mock.calls[0]![0], reopen: () => createGoogleConnectors(root, vault) };
}
