import { createHash } from "node:crypto";
import { entries, header, record, requireGoogle, string } from "./reads.ts";

export type ReplyTarget = { thread: string; message: string; to: string; subject: string; messageId: string; from?: string; replyTo?: string };
export type ReplyOutcome = "verified" | "rejected" | "unconfirmed";
type Request = (url: string, init?: RequestInit) => Promise<Record<string, unknown>>;

function id(value: unknown) {
  const result = string(value);
  requireGoogle(/^[a-zA-Z0-9_-]+$/.test(result));
  return result;
}

function safeHeader(value: string) {
  requireGoogle(value.length <= 998 && !/\p{Cc}/u.test(value));
  return value;
}

function address(value: string) {
  const raw = safeHeader(value).trim();
  const match = /^(?:[^<>,;]+\s*<([^<>]+)>|([^<>]+))$/.exec(raw);
  const email = (match?.[1] ?? match?.[2] ?? "").trim();
  requireGoogle(email.length <= 254 && /^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,}$/i.test(email));
  return email;
}

export function replyTarget(value: unknown): ReplyTarget {
  const thread = record(value);
  const threadId = id(thread["id"]);
  const messages = entries(thread["messages"]);
  const last = messages.at(-1);
  requireGoogle(last && last["threadId"] === threadId);
  const payload = record(last["payload"]);
  const messageId = safeHeader(header(payload, "message-id"));
  requireGoogle(/^<[^<>\s@]+@[^<>\s@]+>$/.test(messageId));
  const subject = safeHeader(header(payload, "subject"));
  requireGoogle(subject.length > 0 && subject.length <= 512);
  const from = safeHeader(header(payload, "from"));
  const replyTo = safeHeader(header(payload, "reply-to"));
  requireGoogle(from);
  return { thread: threadId, message: id(last["id"]), to: address(replyTo || from), from,
    ...(replyTo && { replyTo }), subject: /^re:/i.test(subject) ? subject : "Re: " + subject, messageId };
}

function intentDigest(intent: string) {
  return createHash("sha256").update(intent).digest("hex");
}

export function replyMessage(target: ReplyTarget, body: string, intent?: string, sender?: string) {
  const to = address(target.to);
  const subject = safeHeader(target.subject);
  const messageId = safeHeader(target.messageId);
  requireGoogle(/^<[^<>\s@]+@[^<>\s@]+>$/.test(messageId) && body.length > 0 && body.length <= 8192);
  const encoded = "=?UTF-8?B?" + Buffer.from(subject).toString("base64") + "?=";
  const content = Buffer.from(body).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
  const outgoing = intent ? "X-MC-Intent: " + intentDigest(intent) + "\r\n" : "";
  const from = sender ? "From: " + address(sender) + "\r\n" : "";
  return Buffer.from(outgoing + from + "To: " + to + "\r\nSubject: " + encoded + "\r\nIn-Reply-To: " + messageId +
    "\r\nReferences: " + messageId + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8" +
    "\r\nContent-Transfer-Encoding: base64\r\n\r\n" + content).toString("base64url");
}

export async function dispatchReply(target: ReplyTarget, body: string, intent: string, request: Request,
  persist: () => Promise<boolean | void>, sender: string): Promise<ReplyOutcome> {
  const raw = replyMessage(target, body, intent, sender);
  // A durable intent must be committed before the only send attempt.
  if (await persist() === false) return "unconfirmed";
  let submitted = false;
  try {
    const sent = await request("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId: target.thread, raw }),
    });
    submitted = true;
    if (typeof sent["id"] !== "string" || sent["threadId"] !== target.thread) return "unconfirmed";
    return await verifyReply(target, body, intent, request, sent["id"], false, sender) ? "verified" : "unconfirmed";
  } catch (error) {
    return !submitted && typeof error === "object" && error !== null && "rejected" in error && error.rejected === true
      ? "rejected" : "unconfirmed";
  }
}

async function verifyReply(target: ReplyTarget, body: string, intent: string, request: Request, message: string,
  hashed: boolean, sender: string) {
  const sent = await request("https://gmail.googleapis.com/gmail/v1/users/me/messages/" + id(message) + "?format=full");
  if (sent["threadId"] !== target.thread || !Array.isArray(sent["labelIds"]) || !sent["labelIds"].includes("SENT")) return false;
  const payload = record(sent["payload"]);
  const names = entries(payload["headers"]).map(row => string(row["name"]).toLowerCase());
  if (payload["mimeType"] !== "text/plain" || names.includes("cc") || names.includes("bcc") ||
      ["from", "to", "subject", "x-mc-intent", "in-reply-to"].some(key => names.filter(name => name === key).length !== 1) ||
      address(header(payload, "from")).toLowerCase() !== sender.toLowerCase()) return false;
  if (sent["id"] !== message || header(payload, "x-mc-intent") !== intentDigest(intent) || address(header(payload, "to")) !== target.to ||
    header(payload, "in-reply-to") !== target.messageId) return false;
  const data = record(payload["body"])["data"];
  if (typeof data !== "string" || header(payload, "subject") !== target.subject) return false;
  const text = Buffer.from(data, "base64url").toString("utf8");
  const withoutProviderCrlf = text.replace(/\r\n$/u, "");
  return hashed ? createHash("sha256").update(text).digest("hex") === body ||
    createHash("sha256").update(withoutProviderCrlf).digest("hex") === body
    : text === body || withoutProviderCrlf === body;
}

// Gmail can replace Message-ID. Locate the one matching intent within the original thread.
export async function reconcileReply(target: ReplyTarget, bodyHash: string, intent: string, request: Request, sender: string) {
  const thread = await request("https://gmail.googleapis.com/gmail/v1/users/me/threads/" + id(target.thread) +
    "?format=metadata&metadataHeaders=X-MC-Intent");
  const matches = entries(thread["messages"]).filter(item =>
    header(record(item["payload"]), "x-mc-intent") === intentDigest(intent));
  const message = matches[0]?.["id"];
  return matches.length === 1 && typeof message === "string" &&
    verifyReply(target, bodyHash, intent, request, message, true, sender);
}
