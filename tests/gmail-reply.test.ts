import { expect, it, vi } from "vitest";
import { replyTarget, replyMessage, dispatchReply } from "../src/connectors/google/gmail-reply.ts";

const thread = { id: "thread1", messages: [{ id: "msg1", threadId: "thread1", payload: { headers: [
  { name: "From", value: "Sender <sender@example.test>" },
  { name: "Reply-To", value: "reply@example.test" },
  { name: "Subject", value: "Hello" },
  { name: "Message-ID", value: "<msg1@example.test>" },
] } }] };

it("binds the reply to the latest message and its Reply-To", () => {
  const target = replyTarget(thread);
  expect(target).toMatchObject({ thread: "thread1", message: "msg1", to: "reply@example.test", subject: "Re: Hello" });
  const raw = replyMessage(target, "Thanks");
  expect(Buffer.from(raw, "base64url").toString()).toContain("In-Reply-To: <msg1@example.test>");
  expect(Buffer.from(raw, "base64url").toString()).toContain("To: reply@example.test");
});

it("rejects ambiguous recipients and header injection", () => {
  const headers = thread.messages[0]!.payload.headers.map(h => h.name === "Reply-To" ? { ...h, value: "a@example.test,b@example.test" } : h);
  expect(() => replyTarget({ ...thread, messages: [{ ...thread.messages[0], payload: { headers } }] })).toThrow();
  expect(() => replyMessage({ ...replyTarget(thread), subject: "Hi\r\nBcc: x" }, "body")).toThrow();
});

it("never resends after a timeout and reconciles by the persisted message id", async () => {
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") throw Error("timeout after acceptance");
    return { messages: [{ id: "sent1" }] };
  });
  const result = await dispatchReply(replyTarget(thread), "Thanks", "intent1", request, async () => {}, "me@example.test");
  expect(result).toBe("unconfirmed");
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
