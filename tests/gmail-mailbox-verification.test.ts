import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createMailboxVerification, selfAddressedTarget, type MailboxVerificationRecord, type MailboxSession } from "../src/connectors/google/mailbox-verification.ts";

const email = "owner@example.test";
const message = (patch: Record<string, unknown> = {}) => ({
  id: "message1", threadId: "thread1", labelIds: ["SENT"], payload: { headers: [
    { name: "From", value: "Owner <owner@example.test>" },
    { name: "To", value: "owner@example.test" },
    { name: "Reply-To", value: "owner@example.test" },
    { name: "Subject", value: "Mission Control reply verification" },
    { name: "Message-ID", value: "<message1@example.test>" },
  ] }, ...patch,
});
const thread = (...messages: unknown[]) => ({ id: "thread1", messages: messages.length ? messages : [message()] });

function service(options: { accepted?: boolean; sender?: string; mime?: string; extraTo?: boolean; crash?: boolean } = {}) {
  let saved: MailboxVerificationRecord | undefined;
  let latest = thread();
  let sent = false;
  const calls: string[] = [];
  const reads = { searchMail: async (query: string) => ({ messages: query.includes("rfc822msgid")
    ? sent ? [{ id: "sent1", threadId: "thread1" }] : [] : [{ id: "message1", threadId: "thread1" }] }) } as unknown as MailboxSession["reads"];
  const session: MailboxSession = {
    id: "grant1", expiresAt: Date.now() + 60_000, reads,
    thread: async () => latest,
    request: async (_url, init) => {
      calls.push(init?.method ?? "GET");
      if (_url.includes("/threads/")) return { messages: sent ? [{ id: "sent1", payload: { headers: [{ name: "X-MC-Intent", value: createHash("sha256").update(saved!.intent).digest("hex") }] } }] : [] };
      if (init?.method === "POST") {
        sent = options.accepted ?? true;
        if (options.accepted) throw Error("lost send response");
        return { id: "sent1", threadId: "thread1" };
      }
      return { id: "sent1", threadId: "thread1", labelIds: ["SENT"], payload: { mimeType: options.mime ?? "text/plain", headers: [
        { name: "From", value: options.sender ?? email },
        ...(options.extraTo ? [{ name: "To", value: "extra@example.test" }] : []),
        { name: "Message-ID", value: "<changed@mail.gmail.com>" },
        { name: "X-MC-Intent", value: saved ? createHash("sha256").update(saved.intent).digest("hex") : "" },
        { name: "To", value: email }, { name: "In-Reply-To", value: "<message1@example.test>" },
        { name: "Subject", value: "Re: Mission Control reply verification" },
      ], body: { data: Buffer.from("Mission Control reply verification\r\n").toString("base64url") } } };
    },
  };
  const account = { email, grantId: "grant1", expiresAt: session.expiresAt };
  const create = () => createMailboxVerification({
    inspect: async () => ({ account: { ...account, ...(saved && { verification: saved }) }, mail: session }),
    save: async (_accountId, grantId, expectedIntent, value) => {
      if (grantId !== account.grantId || saved?.intent !== expectedIntent) throw Error("grant or attempt changed");
      saved = value;
      if (options.crash && saved?.state === "unconfirmed") throw Error("interrupted");
    },
  });
  return { create, calls, state: () => saved, replaceThread: (value: ReturnType<typeof thread>) => { latest = value; } };
}

it("selects a reply target only when every message is safely addressed to the same mailbox", () => {
  expect(selfAddressedTarget(thread(), email)).toMatchObject({ thread: "thread1", to: email, messageId: "<message1@example.test>" });
  expect(selfAddressedTarget(thread(message({ payload: { headers: [
    { name: "From", value: "Owner <owner@example.test>" }, { name: "To", value: "owner@example.test" },
    { name: "Cc", value: "colleague@example.test" }, { name: "Subject", value: "Mission Control reply verification" },
    { name: "Message-ID", value: "<shared@example.test>" },
  ] } })), email)).toBeUndefined();
});

it("sends once only after the preview is rechecked and records an exact verified readback", async () => {
  const fake = service();
  const verification = fake.create();
  const preview = await verification.verify("account1", { action: "preview" });
  expect(preview).toMatchObject({ state: "preview", account: email, to: email, body: "Mission Control reply verification" });
  expect(fake.calls.filter(method => method === "POST")).toHaveLength(0);
  if (preview.state !== "preview") throw Error("Expected a preview");
  await expect(verification.verify("account1", { action: "send", ref: preview.ref })).resolves.toEqual({ state: "verified", thread: "thread1" });
  await expect(verification.verify("account1", { action: "send", ref: preview.ref })).resolves.toEqual({ state: "stale" });
  expect(fake.calls.filter(method => method === "POST")).toHaveLength(1);
  expect(fake.state()?.state).toBe("verified");
});

it("rejects changed threads and cancels previews without sending", async () => {
  const fake = service();
  const verification = fake.create();
  const preview = await verification.verify("account1", { action: "preview" });
  if (preview.state !== "preview") throw Error("Expected a preview");
  fake.replaceThread(thread(message({ payload: { headers: [
    { name: "From", value: "Owner <owner@example.test>" }, { name: "To", value: email },
    { name: "Subject", value: "Mission Control reply verification" }, { name: "Message-ID", value: "<new-message@example.test>" },
  ] } })));
  await expect(verification.verify("account1", { action: "send", ref: preview.ref })).resolves.toEqual({ state: "stale" });
  const fresh = await verification.verify("account1", { action: "preview" });
  if (fresh.state !== "preview") throw Error("Expected a fresh preview");
  await expect(verification.verify("account1", { action: "cancel", ref: fresh.ref })).resolves.toEqual({ state: "cancelled" });
  expect(fake.calls.filter(method => method === "POST")).toHaveLength(0);
});

it("persists an uncertain send and reconciles exact readback after restart without another send", async () => {
  const fake = service({ accepted: true });
  const verification = fake.create();
  const preview = await verification.verify("account1", { action: "preview" });
  if (preview.state !== "preview") throw Error("Expected a preview");
  await expect(verification.verify("account1", { action: "send", ref: preview.ref })).resolves.toEqual({ state: "unconfirmed", thread: "thread1" });
  expect(fake.state()?.state).toBe("unconfirmed");
  await expect(fake.create().verify("account1", { action: "reconcile" })).resolves.toEqual({ state: "verified", thread: "thread1" });
  expect(fake.calls.filter(method => method === "POST")).toHaveLength(1);
});

it("rejects external senders, other recipients, drafts, and malformed threads", () => {
  expect(selfAddressedTarget(thread(message({ payload: { headers: [
    { name: "From", value: "sender@example.test" }, { name: "To", value: email },
    { name: "Subject", value: "Mission Control reply verification" }, { name: "Message-ID", value: "<external@example.test>" },
  ] } })), email)).toBeUndefined();
  expect(selfAddressedTarget(thread(message({ labelIds: ["DRAFT"] })), email)).toBeUndefined();
  expect(selfAddressedTarget({ id: "thread1", messages: [] }, email)).toBeUndefined();
});

it("skips unrelated self-addressed conversations even when Gmail search includes them", async () => {
  const fake = service();
  const unrelated = message();
  unrelated.payload.headers[3]!.value = "Password Reset";
  fake.replaceThread(thread(unrelated));
  expect(await fake.create().verify("account1", { action: "preview" })).toEqual({ state: "no-thread" });
  expect(fake.calls).not.toContain("POST");
});

it.each([{ sender: "another@example.test" }, { mime: "text/html" }, { extraTo: true }])(
  "keeps mismatched readback unresolved across restart (%j)", async options => {
    const fake = service(options);
    const verification = fake.create();
    const preview = await verification.verify("account1", { action: "preview" });
    if (preview.state !== "preview") throw Error("Expected a preview");
    expect((await verification.verify("account1", { action: "send", ref: preview.ref })).state).toBe("unconfirmed");
    expect((await fake.create().verify("account1", { action: "reconcile" })).state).toBe("unconfirmed");
    expect(fake.calls.filter(method => method === "POST")).toHaveLength(1);
  });

it("invalidates approval when an earlier message is removed", async () => {
  const fake = service();
  fake.replaceThread(thread(message({ id: "earlier" }), message()));
  const verification = fake.create();
  const preview = await verification.verify("account1", { action: "preview" });
  if (preview.state !== "preview") throw Error("Expected a preview");
  fake.replaceThread(thread());
  expect((await verification.verify("account1", { action: "send", ref: preview.ref })).state).toBe("stale");
  expect(fake.calls).not.toContain("POST");
});

it("never resends an intent recovered before dispatch", async () => {
  const fake = service({ crash: true });
  const verification = fake.create();
  const preview = await verification.verify("account1", { action: "preview" });
  if (preview.state !== "preview") throw Error("Expected a preview");
  await expect(verification.verify("account1", { action: "send", ref: preview.ref })).rejects.toThrow("interrupted");
  expect((await fake.create().verify("account1", { action: "reconcile" })).state).toBe("unconfirmed");
  expect(fake.calls).not.toContain("POST");
});
