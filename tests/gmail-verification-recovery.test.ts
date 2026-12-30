import { expect, it, vi } from "vitest";
import { settings } from "./fixtures/assistant-personal.ts";

it("recovers a lost Gmail response after restart and unlocks replies only for the verified grant", async () => {
  const { api, origin, google, connect, share, accountPath, destination, reopen } = await settings();
  const id = await connect("gmail");
  await share(id);
  const source = (await google.sources())[0]!;
  const path = accountPath(id) + "/reply";
  const { body } = await api.post(path).set(origin).send({}).expect(200);
  const auth = new URL(body.url).searchParams;
  expect(auth.get("scope")).toContain("gmail.send");
  const callback = new URL(auth.get("redirect_uri")!);
  expect(callback.hostname).toBe("127.0.0.1");
  callback.searchParams.set("state", auth.get("state")!);
  callback.searchParams.set("code", "test-code");

  const local = globalThis.fetch;
  const message = (sent: boolean, messageId: string) => ({
    id: sent ? "test" : "seed", threadId: "self", labelIds: ["SENT"],
    payload: { mimeType: "text/plain", headers: [
      { name: "From", value: "Sample <one@example.test>" }, { name: "To", value: "one@example.test" },
      { name: "Subject", value: sent ? "Re: Mission Control reply verification" : "Mission Control reply verification" }, { name: "Message-ID", value: messageId },
      ...(sent ? [{ name: "X-MC-Intent", value: sentId }, { name: "In-Reply-To", value: "<seed@example.test>" }] : [])
    ], body: { data: Buffer.from("Mission Control reply verification").toString("base64url") } }
  });
  const seed = message(false, "<seed@example.test>");
  let sentId = "";
  let sends = 0;
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ scope: auth.get("scope"),
      refresh_token: "fixture-refresh", token_type: "Bearer", access_token: "fixture-access", expires_in: 3600 });
    if (url.hostname !== "gmail.googleapis.com") return local(input, init);
    if (url.pathname.endsWith("/messages/send")) {
      sends++;
      const raw = Buffer.from(JSON.parse(String(init.body)).raw, "base64url").toString();
      sentId = raw.match(/X-MC-Intent: ([a-f0-9]+)/u)![1]!;
      throw Error("Response lost after submission");
    }
    if (url.pathname.endsWith("/messages")) {
      if (sentId && !url.searchParams.get("q")?.includes(sentId.slice(1, -1))) return Response.json({});
      return Response.json({ messages: [{ id: sentId ? "test" : "seed", threadId: "self" }] });
    }
    if (url.pathname.endsWith("/messages/seed")) return Response.json(seed);
    if (url.pathname.endsWith("/messages/test") && sentId) return Response.json(message(true, "<changed@mail.gmail.com>"));
    if (url.pathname.endsWith("/threads/self")) return Response.json({ id: "self", messages: sentId ? [seed, message(true, "<changed@mail.gmail.com>")] : [seed] });
    throw Error("Unexpected Gmail request");
  });
  expect((await fetch(callback)).status).toBe(200);
  expect(await google.replyAccess(source)).toBeUndefined();
  const verify = (data: object) => api.post(path + "/verification").set(origin).send(data).expect(200);
  const preview = (await verify({ action: "preview" })).body;
  expect(preview).toMatchObject({ state: "preview", to: source.email });
  expect(sends).toBe(0);
  expect((await verify({ action: "send", ref: preview.ref })).body.state).toBe("unconfirmed");
  expect(await google.replyAccess(source)).toBeUndefined();
  google.close();
  const restored = reopen();
  restored.attach(destination);
  try {
    expect((await restored.settings()).accounts[0]?.replyVerification).toBe("unconfirmed");
    expect((await restored.verifyMailbox(id, { action: "preview" })).state).toBe("unconfirmed");
    expect((await restored.verifyMailbox(id, { action: "reconcile" })).state).toBe("verified");
    expect((await restored.settings()).accounts[0]?.replyVerification).toBe("verified");
    expect(await restored.replyAccess(source)).toBeDefined();
    await restored.revokeReply(id);
    expect(await restored.replyAccess(source)).toBeUndefined();
    expect((await restored.settings()).accounts[0]?.replyAccess).toBe("off");
    expect(sends).toBe(1);
  } finally { restored.close(); }
});
