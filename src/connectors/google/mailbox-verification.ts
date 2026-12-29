import { createHash, randomUUID } from "node:crypto";
import { dispatchReply, replyTarget, reconcileReply, type ReplyTarget } from "./gmail-reply.ts";
import { verificationSubject, type MailboxVerificationInput, type MailboxVerificationResult } from "../../shared/google-connectors.ts";
import { entries, header, record, requireGoogle, type GoogleReads } from "./reads.ts";

export type MailboxVerificationRecord = { state: "unconfirmed" | "verified"; intent: string; target: ReplyTarget; bodyHash: string };
export type MailboxSession = {
  id: string;
  expiresAt: number;
  reads: GoogleReads;
  thread(id: string, signal: AbortSignal): Promise<unknown>;
  request(url: string, options?: RequestInit): Promise<Record<string, unknown>>;
};
type Account = { email: string; grantId: string; expiresAt: number; verification?: MailboxVerificationRecord };
type Preview = { accountId: string; grantId: string; target: ReplyTarget; snapshot: string; expiresAt: number };

function mailbox(value: string) {
  const match = /^(?:[^<>,;]+\s*<([^<>]+)>|([^<>]+))$/.exec(value.trim());
  const result = (match?.[1] ?? match?.[2] ?? "").trim();
  requireGoogle(/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(result));
  return result.toLowerCase();
}

function onlySelf(value: string, email: string) {
  if (!value) return false;
  try { return value.split(",").length === 1 && mailbox(value) === email.toLowerCase(); }
  catch { return false; }
}

export function selfAddressedTarget(value: unknown, email: string): ReplyTarget | undefined {
  const thread = record(value);
  const threadId = typeof thread["id"] === "string" ? thread["id"] : "";
  const messages = entries(thread["messages"]);
  if (!threadId || !messages.length || messages.length > 100) return;
  for (const message of messages) {
    const labels = message["labelIds"];
    if (message["threadId"] !== threadId || !Array.isArray(labels) || !labels.includes("SENT") ||
        labels.includes("DRAFT") || labels.includes("TRASH")) return;
    const payload = record(message["payload"]);
    const headers = entries(payload["headers"]);
    const subject = header(payload, "subject");
    if (subject !== verificationSubject && subject !== "Re: " + verificationSubject) return;
    const count = (name: string) => headers.filter(item => typeof item["name"] === "string" && item["name"].toLowerCase() === name).length;
    if (count("subject") !== 1 || count("from") !== 1 || count("to") !== 1 || count("cc") > 1 || count("bcc") > 1 || count("reply-to") > 1) return;
    if (!onlySelf(header(payload, "from"), email) || !onlySelf(header(payload, "to"), email) ||
      header(payload, "cc") || header(payload, "bcc") ||
      (header(payload, "reply-to") && !onlySelf(header(payload, "reply-to"), email))) return;
  }
  try {
    const target = replyTarget(thread);
    return onlySelf(target.to, email) ? target : undefined;
  } catch { return; }
}

export function createMailboxVerification(options: {
  inspect(accountId: string): Promise<{ account: Account; mail: MailboxSession }>;
  save(accountId: string, grantId: string, expectedIntent?: string, value?: MailboxVerificationRecord): Promise<void>;
}) {
  const previews = new Map<string, Preview>();
  const inFlight = new Set<string>();
  const body = verificationSubject;

  function snapshot(thread: unknown) {
    const rows = entries(record(thread)["messages"]).map(item => [item["id"], record(item["payload"])["headers"]]);
    return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  }

  async function search(mail: MailboxSession, email: string) {
    const query = `in:sent -in:drafts from:me to:${email} subject:"${verificationSubject}"`;
    const seen = new Set<string>();
    let page: string | undefined;
    for (let count = 0; count < 3; count++) {
      const data = record(await mail.reads.searchMail(query, page, AbortSignal.timeout(20_000)));
      for (const item of entries(data["messages"])) {
        const id = typeof item["id"] === "string" ? item["id"] : "";
        const threadId = typeof item["threadId"] === "string" ? item["threadId"] : "";
        if (!id || !threadId || seen.has(threadId)) continue;
        seen.add(threadId);
        const metadata = await mail.request(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=minimal`);
        const labels = metadata["labelIds"];
        if (!Array.isArray(labels) || !labels.includes("SENT") || labels.includes("DRAFT") || labels.includes("TRASH") || metadata["threadId"] !== threadId) continue;
        const thread = await mail.thread(threadId, AbortSignal.timeout(15_000));
        const target = selfAddressedTarget(thread, email);
        if (target) return { target, snapshot: snapshot(thread) };
      }
      page = typeof data["nextPageToken"] === "string" ? data["nextPageToken"] : undefined;
      if (!page) break;
    }
  }

  async function verify(accountId: string, input: MailboxVerificationInput): Promise<MailboxVerificationResult> {
    const { account, mail } = await options.inspect(accountId);
    requireGoogle(account.grantId === mail.id && account.expiresAt > Date.now());
    if (input.action === "cancel") {
      const preview = previews.get(input.ref);
      if (!preview || preview.accountId !== accountId || preview.grantId !== mail.id || preview.expiresAt <= Date.now()) return { state: "stale" };
      previews.delete(input.ref);
      return { state: "cancelled" };
    }
    const saved = account.verification;
    if (input.action === "reconcile") {
      if (!saved) return { state: "stale" };
      if (saved.state === "verified") return { state: "verified", thread: saved.target.thread };
      if (!await reconcileReply(saved.target, saved.bodyHash, saved.intent, mail.request, account.email)) return { state: "unconfirmed", thread: saved.target.thread };
      await options.save(accountId, mail.id, saved.intent, { ...saved, state: "verified" });
      return { state: "verified", thread: saved.target.thread };
    }
    if (input.action === "preview") {
      if (saved) return { state: saved.state, thread: saved.target.thread };
      const match = await search(mail, account.email);
      if (!match) return { state: "no-thread" };
      const { target } = match;
      const ref = randomUUID();
      const expiresAt = Date.now() + 5 * 60_000;
      for (const [key, value] of previews) if (value.expiresAt <= Date.now()) previews.delete(key);
      if (previews.size >= 16) previews.delete(previews.keys().next().value!);
      previews.set(ref, { accountId, grantId: mail.id, ...match, expiresAt });
      return { state: "preview", ref, account: account.email, to: target.to, subject: target.subject, body, thread: target.thread, expiresAt };
    }
    const preview = previews.get(input.ref);
    if (!preview || preview.accountId !== accountId || preview.grantId !== mail.id || preview.expiresAt <= Date.now() ||
        inFlight.has(input.ref) || saved) return { state: "stale" };
    inFlight.add(input.ref);
    previews.delete(input.ref);
    try {
      const thread = await mail.thread(preview.target.thread, AbortSignal.timeout(15_000));
      const current = selfAddressedTarget(thread, account.email);
      if (preview.expiresAt <= Date.now() || !current || snapshot(thread) !== preview.snapshot || current.thread !== preview.target.thread) return { state: "stale" };
      const intent = randomUUID();
      const attempt = { state: "unconfirmed" as const, intent, target: current, bodyHash: createHash("sha256").update(body).digest("hex") };
      await options.save(accountId, mail.id, undefined, attempt);
      const outcome = await dispatchReply(current, body, intent, mail.request, async () => true, account.email);
      if (outcome === "verified") await options.save(accountId, mail.id, intent, { ...attempt, state: "verified" });
      if (outcome === "rejected") await options.save(accountId, mail.id, intent, undefined);
      return { state: outcome, ...(outcome === "verified" || outcome === "unconfirmed" ? { thread: current.thread } : {}) };
    } finally { inFlight.delete(input.ref); }
  }
  return { verify };
}
