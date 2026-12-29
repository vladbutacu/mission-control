import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openPersonalStore, findSpace } from "../src/assistant/personal/store.ts";
import { replyTarget } from "../src/connectors/google/gmail-reply.ts";

const reply = { account: "me@example.test", intent: "intent", bodyHash: "hash",
  target: { thread: "thread", message: "msg", to: "a@example.test", subject: "Re: Hi", messageId: "<m@example.test>" } };
it.runIf(process.platform === "darwin")("preserves verified and unresolved intent across concurrent previews and restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "reply-journal-"));
  let store = await openPersonalStore(root);
  try {
    const save = (state: "unverified" | "verified" | "stale", intent = "intent") =>
      store.receipt(["read"], { state, kind: "mail", at: 1, reply: { ...reply, intent } }, intent, () => true);
    expect(await save("unverified")).toBe(true);
    expect(await save("stale", "other")).toBe(false);
    expect(await save("unverified", "other")).toBe(false);
    expect(findSpace(await store.read(), ["read"])?.receipt?.reply?.intent).toBe("intent");
    expect(await save("verified")).toBe(true);
    store.close();
    store = await openPersonalStore(root);
    expect(await save("unverified")).toBe(false);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

it("retains original sender and reply-to for review", () => {
  const target = replyTarget({ id: "thread", messages: [{ id: "msg", threadId: "thread", payload: { headers: [
    { name: "From", value: "Sender <a@example.test>" }, { name: "Reply-To", value: "b@example.test" },
    { name: "Subject", value: "Hi" }, { name: "Message-ID", value: "<m@example.test>" },
  ] } }] });
  expect(target).toMatchObject({ from: "Sender <a@example.test>", replyTo: "b@example.test", to: "b@example.test" });
});
