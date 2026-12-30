import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { googleActions } from "../src/assistant/personal/google-actions.ts";
import type { GoogleConnectors, GoogleSource } from "../src/connectors/google/index.ts";
import type { GoogleReceipt } from "../src/assistant/personal/contract.ts";
import { beginGoogle } from "../src/connectors/google/oauth.ts";

function fixture() {
  const thread = { id: "thread1", messages: [{ id: "msg1", threadId: "thread1", payload: { headers: [
    { name: "From", value: "Sender <sender@example.test>" }, { name: "Reply-To", value: "reply@example.test" },
    { name: "Subject", value: "Hello" }, { name: "Message-ID", value: "<msg1@example.test>" },
  ] } }] };
  const read = vi.fn(async () => thread);
  const request = vi.fn(async (_url: string, _init?: RequestInit): Promise<Record<string, unknown>> => {
    throw Error("offline");
  });
  const source = { providerId: "gmail", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [], reads: { thread: read } } as unknown as GoogleSource;
  let enabled = true;
  const google = { replyAccess: async () => enabled ? { id: "write", request } : undefined,
    sources: async () => [source] } as unknown as GoogleConnectors;
  const actions = googleActions(undefined, google);
  let preview: Parameters<Parameters<typeof actions.tools>[1]>[0] | undefined;
  const tool = actions.tools([source], value => { preview = value; return undefined; }).find(t => t.name === "propose_gmail_reply")!;
  async function prepare() {
    await tool.execute({ thread: "thread1", body: "Thanks" }, AbortSignal.timeout(10000));
    if (!preview || preview.kind !== "google") throw Error("Missing preview");
    return preview;
  }
  return { actions, prepare, request, thread, read, revoke: () => { enabled = false; } };
}

it("requests Gmail send separately from existing read-only consent", () => {
  const client = { clientId: "test.apps.googleusercontent.com" };
  const read = new URL(beginGoogle(client, { gmail: true, calendar: false }, "http://127.0.0.1/callback").url);
  const send = new URL(beginGoogle(client, { gmail: true, calendar: false, send: true }, "http://127.0.0.1/callback").url);
  expect(read.searchParams.get("scope")).not.toContain("gmail.send");
  expect(send.searchParams.get("scope")).toContain("gmail.send");
});

it("invalidates confirmation when the thread or grant changes", async () => {
  const f = fixture();
  const first = await f.prepare();
  f.thread.messages[0]!.id = "msg2";
  const saved: GoogleReceipt[] = [];
  expect(await f.actions.execute(first, () => true, async r => { saved.push(r); return true; })).toBe(true);
  expect(saved[0]?.state).toBe("stale");
  expect(f.request).not.toHaveBeenCalled();
  const second = await f.prepare();
  f.revoke();
  expect(await f.actions.execute(second, () => true, async r => { saved.push(r); return true; })).toBe(true);
  expect(saved.at(-1)?.state).toBe("stale");
  expect(f.request).not.toHaveBeenCalled();
});

it("persists uncertainty before sending and reconciles without resending", async () => {
  const f = fixture();
  const preview = await f.prepare();
  const saved: GoogleReceipt[] = [];
  f.request.mockImplementationOnce(async (_url, init) => {
    expect(saved[0]?.state).toBe("unverified");
    expect(init?.method).toBe("POST");
    throw Error("timeout after acceptance");
  });
  await f.actions.execute(preview, () => true, async r => { saved.push(r); return true; });
  const receipt = saved[0]!;
  expect(receipt.reply?.bodyHash).toBe(createHash("sha256").update("Thanks").digest("hex"));
  const id = createHash("sha256").update(receipt.reply!.intent).digest("hex");
  f.request.mockResolvedValueOnce({ messages: [{ id: "sent1", payload: { headers: [{ name: "X-MC-Intent", value: id }] } }] }).mockResolvedValueOnce({ id: "sent1", threadId: "thread1", labelIds: ["SENT"],
    payload: { mimeType: "text/plain", headers: [{ name: "From", value: "me@example.test" }, { name: "X-MC-Intent", value: id }, { name: "To", value: "reply@example.test" },
      { name: "Subject", value: "Re: Hello" }, { name: "In-Reply-To", value: "<msg1@example.test>" }],
      body: { data: Buffer.from("Thanks").toString("base64url") } } });
  expect(await f.actions.reconcile(receipt, ["read"])).toBe(true);
  expect(f.request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
