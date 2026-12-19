// @vitest-environment happy-dom
/* global document, HTMLInputElement, HTMLElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";

const root = document.createElement("main");
const health = { protocol: 1, epoch: "service", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const observed = "2026-12-10T09:10:00.000Z";
const show = (snapshot: ViewerSnapshot) => act(async () => {
  if (!root.isConnected) document.body.append(root);
  render(h(Reader, { snapshot }), root);
});
const click = (selector: string) => act(async () => root.querySelector<HTMLElement>(selector)!.click());

afterEach(() => {
  render(null, root);
  root.remove();
});

it("keeps a mailbox gap visible in Chat and an empty Inbox until complete recovery", async () => {
  const view = (gap: boolean) => ({
    health, items: [], coverage: [{ resource: "mailbox" as const, count: 0, through: observed, gap }],
  });
  const status = () => root.querySelector(".flow:not([hidden]) .monitor[role=status]")?.textContent;
  await show(view(true));
  expect(status()).toContain("Gmail is incomplete");
  await click('[aria-label="Inbox"]');
  expect(status()).toContain("Gmail is incomplete");
  const input = root.querySelector<HTMLInputElement>("input")!;
  input.focus();
  await show(view(false));
  expect(status()).not.toContain("incomplete");
  expect(status()).toContain("Gmail");
  expect(document.activeElement).toBe(input);
});

it("keeps the supplied next step separate from the dated message and retires a changed revision", async () => {
  const received = "2026-12-09T10:15:00.000Z";
  const item = {
    id: "private-message", revision: 1, title: "Check the collection time", note: "Choose a pickup window.",
    text: "Open <a>our form</a> by Friday.",
    provenance: { resource: "mailbox" as const, reference: "opaque-reference", thread: "opaque-thread",
      revision: "82", observed, received },
  };
  await show({ health, items: [item] });
  expect(root.querySelector(".brief h1")?.textContent).toBe(item.title);
  await click(".brief-route button");
  const article = root.querySelector("article")!;
  expect(article.querySelector(".recommend")?.textContent).toBe(item.note);
  expect(article.querySelector(".source")?.textContent).toBe(item.text);
  expect(article.querySelector("a")).toBeNull();
  expect(article.querySelector(".source-label")?.textContent).toContain("Gmail");
  expect(article.querySelector("time")?.getAttribute("datetime")).toBe(received);
  expect(article.textContent).toContain("Received");
  expect(root.textContent).not.toContain("opaque-");
  await show({ health, items: [{ ...item, revision: 2, note: "Revised request" }] });
  expect(root.querySelector("article")).toBeNull();
  expect(root.textContent).not.toContain(item.note);
});

it("does not substitute the last sync for an unknown message arrival time", async () => {
  const item = {
    id: "message", revision: 2, title: "Read the update", note: "Check the details.", text: "Five options are available.",
    provenance: { resource: "mailbox" as const, reference: "opaque", thread: "thread", observed, revision: "10" },
  };
  await show({ health, items: [item] });
  await click('[aria-label="Inbox"]');
  await click(".queue button");
  const article = root.querySelector("article")!;
  expect(article.querySelector(".source-label")?.textContent).toBe("Gmail");
  expect(article.textContent).not.toContain("Received");
  expect(article.querySelector("time")).toBeNull();
});

it("shows a first mailbox sync once and gives sparse messages an accessible name", async () => {
  const initial = { resource: "mailbox" as const, count: 0, through: null, gap: true };
  const waiting = { health: { ...health, mode: "blocked" as const }, items: [], coverage: [initial] };
  await show(waiting);
  const status = root.querySelector(".brief .monitor")!;
  expect(status.textContent).toContain("first complete sync");
  expect(status.textContent).not.toContain("couldn’t be read");
  const item = { id: "private-message", revision: 1, note: "Check the attachment.", text: "",
    provenance: { resource: initial.resource, reference: "opaque", thread: "thread", observed, revision: "10" } };
  await show({ health, items: [item] });
  await click('[aria-label="Inbox"]');
  expect(root.querySelector(".queue button")?.getAttribute("aria-label")).toBe("Message in Gmail");
  await click(".queue button");
  expect(root.querySelector(".source")?.textContent).toContain("No excerpt available");
});
