import { expect, it, vi } from "vitest";
import { ticketFollowupReply } from "../src/assistant/personal/ticket-followup-reply.ts";
import { googleActions } from "../src/assistant/personal/google-actions.ts";
it("creates an exact Gmail review proposal for the linked Inbox thread without requiring a live send grant", async () => {
  const proposal = { ref: "gmail-preview", kind: "google", allowed: false,
    change: { kind: "mail", account: "private@example.test", to: "customer@example.test", subject: "Export", body: "Qualified update",
      reply: { thread: "thread-1", message: "message-1", to: "customer@example.test", subject: "Export" } } } as const;
  let offered: unknown;
  const actions = { tools: vi.fn((_sources: unknown[], offer: (value: typeof proposal) => unknown) => [{ name: "propose_gmail_reply",
    execute: async (args: unknown) => { expect(args).toEqual({ account: "private@example.test", thread: "thread-1", body: "Qualified update" });
      offered = offer(proposal); return { status: "Local preview only" }; } }]) };
  const present = vi.fn();
  const notify = vi.fn();
  const state = { read: async () => ({ feeds: [], advice: [{ key: "k", id: "message-1", thread: "thread-1", access: [], evidence: [],
    item: { ref: "inbox-1", title: "Export", detail: "Report", at: 1,
      source: { account: "private@example.test", provider: "Gmail" as const } } }] }) };
  const prepare = ticketFollowupReply({ state: state as unknown as Parameters<typeof ticketFollowupReply>[0]["state"],
    google: { sources: async () => [{ email: "private@example.test", providerId: "gmail" }] } as never,
    actions: actions as never, decisions: { present } as never, notify });
  const guard = vi.fn(async () => true);
  const accepted = await prepare({ sample: { id: "chat-1", revision: 1, context: "context" } } as never,
    "inbox:inbox-1", "Qualified update", () => true, guard);
  expect(accepted).toBe(true);
  expect(offered).toBeUndefined();
  expect(present).toHaveBeenCalledWith(expect.objectContaining({ id: "chat-1" }), proposal, guard);
  expect(notify).toHaveBeenCalledOnce();
});

it("does not prepare a reply when the latest message no longer matches the linked Inbox message", async () => {
  const present = vi.fn();
  const wrongMessage = { kind: "google", allowed: true, change: { kind: "mail", reply: {
    thread: "thread-1", message: "message-2", to: "new@example.test", subject: "Re: Export",
  } } } as never;
  const actions = { tools: (_sources: unknown[], offer: (value: never) => unknown) => [{ name: "propose_gmail_reply",
    execute: async () => { offer(wrongMessage); } }] };
  const state = { read: async () => ({ feeds: [], advice: [{ key: "k", id: "message-1", thread: "thread-1", access: [], evidence: [],
    item: { ref: "inbox-1", title: "Export", detail: "Report", at: 1,
      source: { account: "private@example.test", provider: "Gmail" as const } } }] }) };
  const prepare = ticketFollowupReply({ state: state as never,
    google: { sources: async () => [{ email: "private@example.test", providerId: "gmail" }] } as never,
    actions: actions as never, decisions: { present } as never, notify: () => {} });
  expect(await prepare({ sample: { id: "chat-1", revision: 1, context: "context" } } as never,
    "inbox:inbox-1", "Old update", () => true, async () => true)).toBe(false);
  expect(present).not.toHaveBeenCalled();
});

it("keeps a simulated reviewed reply bound to the Inbox message through revoked access and uncertain dispatch", async () => {
  const originalThread = { id: "thread-1", messages: [{ id: "message-1", threadId: "thread-1", payload: { headers: [
    { name: "From", value: "Customer <customer@example.test>" }, { name: "Subject", value: "Export" },
    { name: "Message-ID", value: "<message-1@example.test>" },
  ] } }] };
  let thread = originalThread;
  let allowed = true;
  let requestMode: "revoke" | "timeout" = "revoke";
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      if (requestMode === "timeout") throw Error("simulated timeout after dispatch");
      return { id: "sent-1", threadId: "thread-1" };
    }
    return {};
  });
  const source = { providerId: "gmail", email: "private@example.test", subject: "private@example.test", grant: "grant-1", calendars: [],
    reads: { thread: async () => thread } };
  const google = { sources: async () => [source], replyAccess: async () => allowed
    ? { id: "send-1", request, expiresAt: Date.now() + 60_000 } : undefined };
  const actions = googleActions(undefined, google as never);
  const present = vi.fn();
  const state = { read: async () => ({ feeds: [], advice: [{ key: "k", id: "message-1", thread: "thread-1", access: [], evidence: [],
    item: { ref: "inbox-1", title: "Export", detail: "Report", at: 1,
      source: { account: "private@example.test", provider: "Gmail" as const } } }] }) };
  const prepare = ticketFollowupReply({ state: state as never, google: google as never, actions,
    decisions: { present } as never, notify: () => {} });
  const discussion = { sample: { id: "chat-1", revision: 1, context: "context" } } as never;
  const makePreview = async () => {
    const guard = async () => true;
    expect(await prepare(discussion, "inbox:inbox-1", "Qualified update", () => true,
      guard)).toBe(true);
    const preview = present.mock.lastCall?.[1] as Parameters<typeof actions.execute>[0];
    return { preview, guard };
  };
  const receipts: string[] = [];
  const save = async (value: { state: string }) => { receipts.push(value.state); return true; };
  const changedMessage = await makePreview();
  thread = { id: "thread-1", messages: [{ id: "message-2", threadId: "thread-1", payload: { headers: [
    { name: "From", value: "Customer <customer@example.test>" }, { name: "Reply-To", value: "new@example.test" },
    { name: "Subject", value: "Export" }, { name: "Message-ID", value: "<message-2@example.test>" },
  ] } }] };
  expect(await actions.execute(changedMessage.preview, () => true, save, changedMessage.guard)).toBe(true);
  expect(receipts.at(-1)).toBe("stale");
  expect(request).not.toHaveBeenCalled();
  thread = originalThread;
  const invalidated = await makePreview();
  expect(await actions.execute(invalidated.preview, () => true, save, async () => false)).toBe(false);
  expect(receipts.at(-1)).toBe("stale");
  expect(request).not.toHaveBeenCalled();
  const revoked = await makePreview();
  allowed = false;
  expect(await actions.execute(revoked.preview, () => true, save, revoked.guard)).toBe(true);
  expect(receipts.at(-1)).toBe("stale");
  expect(request).not.toHaveBeenCalled();

  allowed = true;
  requestMode = "timeout";
  const uncertain = await makePreview();
  expect(await actions.execute(uncertain.preview, () => true, save, uncertain.guard)).toBe(true);
  expect(receipts.at(-1)).toBe("unverified");
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
