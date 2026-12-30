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
  await act(async () => Array.from(host.querySelectorAll("button")).find(item => item.textContent === "Remove reply access")!.click());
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
  expect(host.textContent).toContain("Gmail → Access");
  await act(async () => render(h(GoogleReceipt, { receipt: { kind: "mail", state: "unverified", at: 1,
    reply: { target: reply, account: "me@example.test", intent: "intent", bodyHash: "hash" } }, act: action, timeZone: "UTC" }), host));
  expect(host.querySelector("a")?.href).toContain("#all/thread1");
  await act(async () => host.querySelector("button")!.click());
  expect(action).toHaveBeenCalledWith("reconcile", "intent");
  act(() => render(null, host));
});

it("previews the self-reply, cancels and checks an uncertain submission without resending", async () => {
  api.mockReset();
  const host = document.createElement("div");
  const account: GoogleAccount = { id: "one", email: "me@example.test", providerId: "gmail", calendars: [], shared: false,
    replyAccess: "connected", replyVerification: "required" };
  const refresh = vi.fn(async () => {});
  const preview = { state: "preview", ref: "once", account: account.email, to: account.email, subject: "Re: Test",
    thread: "abc", body: "Mission Control reply verification", expiresAt: Date.now() + 60_000 };
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === label);
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
  };
  const expectAction = (body: object) => expect(api).toHaveBeenLastCalledWith("/api/connectors/google/accounts/one/reply/verification",
    { method: "POST", body: JSON.stringify(body) });
  try {
    await act(async () => render(h(GmailReplyAccess, { account, refresh }), host));
    expect(api).not.toHaveBeenCalled();
    api.mockResolvedValueOnce(preview);
    await click("Verify mailbox");
    expectAction({ action: "preview" });
    for (const text of [preview.account, preview.subject, preview.body]) expect(host.textContent).toContain(text);
    expect(host.querySelector("a")?.href).toContain("abc");
    api.mockResolvedValueOnce({ state: "cancelled" });
    await click("Cancel test");
    expectAction({ action: "cancel", ref: "once" });
    expect(host.textContent).not.toContain(preview.body);
    api.mockResolvedValueOnce(preview);
    await click("Verify mailbox");
    api.mockRejectedValueOnce(Error("offline"));
    await click("Send test reply");
    expectAction({ action: "send", ref: "once" });
    expect(host.textContent).not.toContain("Send test reply");
    api.mockResolvedValueOnce({ state: "verified", thread: "abc" });
    await click("Check Gmail");
    expectAction({ action: "reconcile" });
    expect(host.textContent).toContain("Mailbox verified");
  } finally { act(() => render(null, host)); }
});

it("shows verification status at Access and never offers another send for an unresolved attempt", async () => {
  const { GoogleAccess } = await import("../src/ui/features/connectors/google-access.tsx");
  const host = document.createElement("div");
  const account: GoogleAccount = { id: "one", email: "me@example.test", providerId: "gmail", calendars: [], shared: false,
    replyAccess: "connected", replyVerification: "unconfirmed" };
  try {
    await act(async () => render(h(GoogleAccess, { account, refresh: vi.fn(), sam: undefined }), host));
    expect(host.textContent).toContain("Test reply unconfirmed");
    await act(async () => render(h(GmailReplyAccess, { account, refresh: vi.fn() }), host));
    expect(host.textContent).toContain("Check Gmail");
    expect(host.textContent).not.toContain("Verify mailbox");
    expect(host.textContent).not.toContain("Send test reply");
  } finally { act(() => render(null, host)); }
});
