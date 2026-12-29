// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { GmailReplyAccess } from "../src/ui/features/connectors/gmail-reply-access.tsx";
import { GoogleReceipt, GoogleReview } from "../src/ui/features/assistant/viewer/personal-google.tsx";
import type { GoogleAccount } from "../src/shared/google-connectors.ts";

const api = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));

it("requests separate consent and removes only reply access", async () => {
  const host = document.createElement("div");
  const account = { id: "one", email: "me@example.test", providerId: "gmail", calendars: [], shared: true,
    replyAccess: "off" } as GoogleAccount;
  const refresh = vi.fn(async () => {});
  api.mockResolvedValueOnce({ id: "attempt", url: "https://accounts.google.com/o/oauth2/v2/auth" });
  await act(async () => render(h(GmailReplyAccess, { account, refresh }), host));
  await act(async () => host.querySelector("button")!.click());
  expect(api).toHaveBeenCalledWith("/api/connectors/google/accounts/one/reply", { method: "POST", body: "{}" });
  expect(host.querySelector("a")?.href).toContain("accounts.google.com");
  api.mockResolvedValueOnce(undefined);
  await act(async () => render(h(GmailReplyAccess, { account: { ...account, replyAccess: "connected" }, refresh, key: "next" }), host));
  await act(async () => host.querySelector("button")!.click());
  expect(api).toHaveBeenLastCalledWith("/api/connectors/google/accounts/one/reply", { method: "DELETE" });
  expect(refresh).toHaveBeenCalledOnce();
  act(() => render(null, host));
});

it("shows the thread and offers readback without another send", async () => {
  const host = document.createElement("div");
  const action = vi.fn(async () => {});
  const reply = { thread: "thread1", message: "msg1", to: "reply@example.test", subject: "Re: Hi", messageId: "<m@example.test>" };
  await act(async () => render(h(GoogleReview, { proposal: { kind: "google", ref: "ref", allowed: false,
    change: { kind: "mail", account: "me@example.test", to: reply.to, subject: reply.subject, body: "Thanks", reply } },
    act: action, timeZone: "UTC" }), host));
  expect(host.textContent).toContain("thread1");
  expect(host.textContent).toContain("reply@example.test");
  expect(host.textContent).not.toContain("Send email");
  await act(async () => render(h(GoogleReceipt, { receipt: { kind: "mail", state: "unverified", at: 1,
    reply: { target: reply, account: "me@example.test", intent: "intent", bodyHash: "hash" } }, act: action, timeZone: "UTC" }), host));
  expect(host.querySelector("a")?.href).toContain("#all/thread1");
  await act(async () => host.querySelector("button")!.click());
  expect(action).toHaveBeenCalledWith("reconcile", "intent");
  act(() => render(null, host));
});
