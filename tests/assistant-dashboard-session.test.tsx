// @vitest-environment happy-dom
/* global document, window */
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { viewerSession } from "../src/ui/features/assistant/viewer/session.ts";

const origin = "http://127.0.0.1:4021";
function paired() {
  const postMessage = vi.fn((_data: unknown, _origin: string, [port]: MessagePort[]) => {
    port!.postMessage(true);
    port!.close();
  });
  vi.spyOn(window, "parent", "get").mockReturnValue({ postMessage } as unknown as typeof window);
  const request = vi.fn(async (path: string, _init: RequestInit) => {
    if (path === "/v1/dashboard") return Response.json({ origin });
    if (path === "/v1/session") return Response.json({ token: "sample", expiresAt: Date.now() + 10000 });
    if (path === "/v1/updates") return new Response(new ReadableStream());
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", request);
  const display = vi.fn();
  const client = viewerSession(display);
  afterEachCleanup = client.lock;
  return { client, request, display, postMessage };
}
let afterEachCleanup: () => void;
afterEach(() => {
  afterEachCleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens with a digest at Mission Control and a fresh proof at Sam", async () => {
  const { client, request, postMessage } = paired();
  await client.open();
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "/v1/dashboard", "/v1/session", "/v1/updates",
  ]);
  const [, grant] = request.mock.calls;
  const raw = new Headers(grant![1].headers).get("Authorization")!.slice(7);
  expect(raw).toMatch(/^[a-f0-9]{64}$/);
  expect(grant![1].body).toBeUndefined();
  expect(postMessage).toHaveBeenCalledWith({
    type: "sam-access", digest: createHash("sha256").update(raw).digest("hex")
  }, origin, [expect.anything()]);
  for (const [, init] of request.mock.calls) {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
  }
});

it("keeps the proof private if the parent refuses or the viewer locks during registration", async () => {
  const { client, request, postMessage } = paired();
  postMessage.mockImplementationOnce((_, __, [port]) => { port!.postMessage(false); port!.close(); });
  await client.open();
  postMessage.mockImplementationOnce(() => {});
  const opening = client.open();
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
  client.lock();
  await opening;
  expect(request.mock.calls.map(([url]) => url)).toEqual(["/v1/dashboard", "/v1/dashboard"]);
});

it("sends a confirmed reminder edit intact and keeps text corrections in their own field", async () => {
  const { client, request } = paired();
  await client.open();
  const edit = { text: "Lunch", revision: 3, date: "2027-10-31", time: "02:30", timeZone: "Europe/Rome",
    due: Date.parse("2027-10-31T02:30+01:00") };
  await client.act("edit-reminder", "reminder", edit);
  const [url, sent] = request.mock.lastCall!;
  expect(url).toBe("/v1/personal/edit-reminder");
  expect(new Headers(sent.headers).get("X-Target")).toBe("reminder");
  expect(JSON.parse(String(sent.body))).toEqual(edit);
  await client.act("correct", "fact", "Gate B");
  expect(JSON.parse(String(request.mock.lastCall![1].body))).toEqual({ body: "Gate B" });
});

it("offers retry without sending a proof to an unexpected origin", async () => {
  const { client, request, display } = paired();
  request.mockResolvedValueOnce(Response.json({ origin: "https://example.invalid" }));
  await client.open();
  expect(request).toHaveBeenCalledTimes(1);
  expect(display).toHaveBeenLastCalledWith("locked", expect.any(String));
  await client.open();
  expect(request.mock.lastCall?.[0]).toBe("/v1/updates");
});

it("discards a late grant after cancellation and stays closed on return", async () => {
  const { client, request, display } = paired();
  let resolve!: (response: Response) => void;
  request.mockResolvedValueOnce(Response.json({ origin }))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const opening = client.open();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  client.lock();
  resolve(Response.json({ token: "late", expiresAt: Date.now() + 10000 }));
  await opening;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(display).toHaveBeenLastCalledWith("locked", "");
  expect(request).toHaveBeenCalledTimes(2);
});

it("waits for visibility and restores once after freeze without replaying chat", async () => {
  const { client, request } = paired();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await client.open();
  expect(request).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  await client.send({ text: "sample" });
  document.dispatchEvent(new Event("freeze"));
  expect(request.mock.lastCall?.[0]).toBe("/v1/lock");
  document.dispatchEvent(new Event("resume"));
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(8));
  expect(request.mock.calls.filter(([url]) => url === "/v1/chat")).toHaveLength(1);
  expect(request.mock.calls[1]![1].headers).not.toEqual(request.mock.calls[6]![1].headers);
});

it("renews an expired session on foreground return", async () => {
  const { client, request } = paired();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await client.open();
  clock.mockReturnValue(now + 11000);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(6));
  expect(request.mock.lastCall?.[0]).toBe("/v1/updates");
});

it("drops a lost stream while hidden and obtains a new session on return", async () => {
  const { client, request } = paired();
  let end!: () => void;
  request.mockResolvedValueOnce(Response.json({ origin }))
    .mockResolvedValueOnce(Response.json({ token: "sample", expiresAt: Date.now() + 10000 }))
    .mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { end = () => controller.close(); } })));
  await client.open();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  end();
  await vi.waitFor(() => expect(request.mock.lastCall?.[0]).toBe("/v1/lock"));
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(7));
  expect(request.mock.calls[4]![0]).toBe("/v1/dashboard");
});

async function shortSession(nextUpdate = "update") {
  const { client, request, display } = paired();
  let grants = 0;
  const snapshot = { health: { coverage: "synthetic" }, items: [], sampleChat: { revision: 1, turns: [] } };
  request.mockImplementation(async path => {
    if (path === "/v1/dashboard") return Response.json({ origin });
    if (path === "/v1/session") {
      grants++;
      return Response.json({ token: "access" + grants, expiresAt: Date.now() + (grants === 1 ? 3000 : 300000) });
    }
    if (path === "/v1/updates") return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode((grants === 1 ? "update" : nextUpdate) + "\n")); },
    }));
    if (path === "/v1/inbox") return Response.json(snapshot);
    return new Response(null, { status: 204 });
  });
  await client.open();
  await vi.waitFor(() => expect(display).toHaveBeenLastCalledWith(snapshot));
  display.mockClear();
  return { client, request, display, snapshot };
}

it("renews access before sending a question that could outlive the session", async () => {
  const { client, request, display } = await shortSession();
  await client.send({ text: "Which entrance?" });
  const chat = request.mock.calls.filter(([url]) => url === "/v1/chat");
  expect(chat).toHaveLength(1);
  expect(new Headers(chat[0]![1].headers).get("Authorization")).toBe("Bearer access2");
  expect(request.mock.calls.filter(([url]) => url === "/v1/session")).toHaveLength(2);
  expect(display.mock.calls.some(([state]) => typeof state === "string")).toBe(false);
});

it("keeps the active screen while renewing in the background without sending anything", async () => {
  const { request, display } = await shortSession();
  await vi.waitFor(() => expect(request.mock.calls.filter(([url]) => url === "/v1/updates")).toHaveLength(2));
  const revoke = request.mock.calls.find(([url]) => url === "/v1/lock");
  expect(new Headers(revoke![1].headers).get("Authorization")).toBe("Bearer access1");
  expect(request.mock.calls.some(([url]) => url === "/v1/chat" || url.endsWith("/confirm"))).toBe(false);
  expect(display.mock.calls.some(([state]) => typeof state === "string")).toBe(false);
});

it("refuses to send into a different conversation when access renews", async () => {
  const { client, request, snapshot } = await shortSession();
  snapshot.sampleChat.revision++;
  await expect(client.send({ text: "Which entrance?" })).rejects.toThrow();
  expect(request.mock.calls.some(([url]) => url === "/v1/chat")).toBe(false);
  const revoke = request.mock.calls.find(([url]) => url === "/v1/lock");
  expect(new Headers(revoke![1].headers).get("Authorization")).toBe("Bearer access2");
});

it("abandons a pending handover when the page freezes", async () => {
  const { client, request, display } = await shortSession();
  let release!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const result = client.send({ text: "Which entrance?" });
  document.dispatchEvent(new Event("freeze"));
  release(Response.json({ origin }));
  await expect(result).rejects.toThrow();
  expect(request.mock.calls.some(([url]) => url === "/v1/chat")).toBe(false);
  expect(display).toHaveBeenLastCalledWith("locked", expect.any(String));
});

it("clears the previous composer on an erase at the start of the replacement stream", async () => {
  const { request, display } = await shortSession("erase");
  await vi.waitFor(() => expect(request.mock.calls.filter(([url]) => url === "/v1/inbox")).toHaveLength(3));
  expect(display.mock.calls.some(([state]) => state.clearing)).toBe(true);
});

it("recovers a transient renewal failure without sending the question again", async () => {
  const { client, request, display } = await shortSession();
  request.mockRejectedValueOnce(Error("Temporarily unavailable"));
  await expect(client.send({ text: "Which entrance?" })).rejects.toThrow();
  expect(request.mock.calls.some(([url]) => url === "/v1/chat")).toBe(false);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1600);
  await vi.waitFor(() => expect(request.mock.calls.filter(([url]) => url === "/v1/updates")).toHaveLength(2));
  expect(display.mock.calls.some(([state]) => typeof state === "string")).toBe(false);
  expect(request.mock.calls.some(([url]) => url === "/v1/chat")).toBe(false);
  clock.mockRestore();
});
