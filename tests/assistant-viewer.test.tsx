// @vitest-environment happy-dom
/* global document, window, HTMLInputElement, HTMLElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ui } from "../src/ui/app/state.ts";
import { renderAssistant } from "../src/ui/features/assistant/page.tsx";

const root = document.createElement("main");
root.id = "viewContent";

afterEach(() => {
  render(null, root);
  root.remove();
  vi.unstubAllGlobals();
});

it("opens Sam inside Assistant and keeps the private document through dashboard refreshes", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  Object.assign(ui, { assistantEnabled: true, simulationEnabled: false, viewerOrigin: "http://[::1]:41000", view: "assistant" });
  // Keep the frame detached. The browser check owns loading the private document.
  vi.spyOn(document, "getElementById").mockReturnValueOnce(root).mockReturnValueOnce(root);
  await act(async () => renderAssistant());
  const frame = root.querySelector("iframe");
  expect(frame?.title).toBe("Sam");
  expect(frame?.getAttribute("src")).toBe("http://[::1]:41000/");
  expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(root.querySelector("a, button")).toBeNull();
  await act(async () => renderAssistant());
  expect(root.querySelector("iframe")).toBe(frame);
  expect(request).not.toHaveBeenCalled();
});

it("keeps the sample simulation opt-in alongside the embedded viewer", async () => {
  const request = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", request);
  Object.assign(ui, { assistantEnabled: true, simulationEnabled: true, viewerOrigin: "http://[::1]:41000", view: "assistant" });
  vi.spyOn(document, "getElementById").mockReturnValueOnce(root).mockReturnValueOnce(root);
  await act(async () => renderAssistant());
  expect(root.querySelector("iframe")?.title).toBe("Sam");
  expect(request).not.toHaveBeenCalled();
  const simulation = root.querySelector("a");
  expect(simulation?.textContent).toBe("Open simulation");
  expect(simulation?.target).toBe("");
  expect(simulation?.getAttribute("href")).toBe("/?simulation=1#/assistant");
  const previous = window.location.href;
  try {
    window.history.replaceState(null, "", simulation!.href);
    await act(async () => renderAssistant());
    expect(root.querySelector("iframe")).toBeNull();
    expect(request).toHaveBeenCalledWith("/api/assistant", expect.anything());
  } finally { window.history.replaceState(null, "", previous); }
});

it("keeps the query and focus through updates and closes an outdated decision", async () => {
  const { Reader } = await import("../src/ui/features/assistant/viewer/reader.tsx");
  const health = { protocol: 1, epoch: "fixture", mode: "ready", coverage: "synthetic", lastSuccess: null } as const;
  const item = { id: "opaque", revision: 1, text: "Delivery\nThursday", note: "Check date" };
  const show = (revision: number) => render(h(Reader, { snapshot: { health, items: [{ ...item, revision }] } }), root);
  document.body.append(root);
  show(1);
  const click = (selector: string) => act(async () => root.querySelector<HTMLElement>(selector)!.click());
  await click('[aria-label="Inbox"]');
  const input = root.querySelector<HTMLInputElement>("input")!;
  input.focus();
  input.value = "Del";
  await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
  show(2);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("Del");
  expect(root.textContent).not.toContain("opaque");
  expect(root.querySelector(".queue small")?.textContent).toBe("Thursday");
  await click(".queue button");
  expect(root.querySelector(".reading h1")?.textContent).toBe("Delivery");
  expect(root.querySelector(".recommend")?.textContent).toBe("Check date");
  expect(root.querySelector(".source")?.textContent).toBe("Thursday");
  show(3);
  expect(root.querySelector(".reading")).toBeNull();
  expect(root.textContent).toContain("changed");
});

it("clears the reader on a lost update stream even while a reload is pending", async () => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const updates = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const reader = vi.fn();
  const client = viewerSession(reader);
  const pending = new Promise<Response>(() => {});
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: "ephemeral", expiresAt: Date.now() + 12000 }))
    .mockResolvedValueOnce(new Response(updates))
    .mockResolvedValueOnce(Response.json({ items: [] }))
    .mockReturnValueOnce(pending)
    .mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    stream.enqueue(new TextEncoder().encode("update\n"));
    await vi.waitFor(() => expect(reader).toHaveBeenLastCalledWith({ items: [] }));
    stream.enqueue(new TextEncoder().encode("update\n"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    stream.close();
    await vi.waitFor(() => expect(reader).toHaveBeenCalledWith("reconnecting"));
    await vi.waitFor(() => expect(reader).toHaveBeenCalledWith("locked", expect.any(String)));
  } finally { client.lock(); }
});

it("does not reconnect with a viewer token that expired during the retry delay", async () => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const reader = vi.fn((state: unknown) => { if (state === "reconnecting") clock.mockReturnValue(now + 1000); });
  const client = viewerSession(reader);
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: "ephemeral", expiresAt: now + 200 }))
    .mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.close(); } })))
    .mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    await vi.waitFor(() => expect(reader).toHaveBeenCalledWith("locked", expect.any(String)));
    expect(reader).toHaveBeenCalledWith("reconnecting");
    expect(request.mock.calls.filter(([url]) => url === "/v1/updates")).toHaveLength(1);
  } finally { client.lock(); clock.mockRestore(); }
});

it.each(["headers", "body"])("requires fresh unlock after sleep while waiting for unlock %s", async stage => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const reader = vi.fn();
  const client = viewerSession(reader);
  const request = vi.fn().mockImplementationOnce(async () => {
    if (stage === "headers") clock.mockReturnValue(now + 6000);
    return { ok: true, json: async () => {
      if (stage === "body") clock.mockReturnValue(now + 6000);
      return { token: "ephemeral", expiresAt: now + 300000 };
    } };
  }).mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    expect(request.mock.calls.filter(([url]) => url === "/v1/updates")).toHaveLength(0);
    expect(reader).toHaveBeenLastCalledWith("locked", expect.any(String));
  } finally { client.lock(); clock.mockRestore(); }
});

it("drops a session already expired on delivery without sending the token", async () => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  const reader = vi.fn();
  const client = viewerSession(reader);
  const request = vi.fn().mockResolvedValueOnce(Response.json({ token: "expired", expiresAt: Date.now() - 1 }))
    .mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    expect(request).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenLastCalledWith("locked", expect.any(String));
  } finally { client.lock(); }
});

it("withdraws a dated advisory at its cutoff while fresh evidence is still loading", async () => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode("update\n"));
  } });
  const reader = vi.fn();
  const client = viewerSession(reader);
  const dated = { items: [], health: { mode: "ready" }, advisoriesValidFor: 200,
    advisories: [{ status: "ready", evidence: [{ assertion: { text: "Dated turn" } }] }] };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: "ephemeral", expiresAt: Date.now() + 12000 }))
    .mockResolvedValueOnce(new Response(stream))
    .mockResolvedValueOnce(Response.json(dated))
    .mockReturnValueOnce(new Promise<Response>(() => {}))
    .mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    await vi.waitFor(() => expect(reader).toHaveBeenLastCalledWith(dated));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    expect(JSON.stringify(reader.mock.lastCall)).not.toContain("Dated turn");
  } finally { client.lock(); }
});

it("never displays a quotation that expired in transit", async () => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const reader = vi.fn(), client = viewerSession(reader);
  const updates = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode("update\n"));
  } });
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: "ephemeral", expiresAt: now + 12000 }))
    .mockResolvedValueOnce(new Response(updates))
    .mockResolvedValueOnce({ ok: true, json: async () => {
      clock.mockReturnValue(now + 100);
      return { items: [{ id: "unrelated" }], health: { mode: "ready" }, advisoriesValidFor: 100,
        advisories: [{ status: "ready", evidence: [{ assertion: { text: "Old text" } }] }] };
    } })
    .mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    await vi.waitFor(() => expect(reader).toHaveBeenCalledWith(expect.objectContaining({ items: [{ id: "unrelated" }] })));
    expect(JSON.stringify(reader.mock.calls)).not.toContain("Old text");
  } finally { clock.mockRestore(); client.lock(); }
});

it("hides the reader immediately but lets a final draft finish before locking on pagehide", async () => {
  const { viewerSession } = await import("../src/ui/features/assistant/viewer/session.ts");
  const display = vi.fn();
  const client = viewerSession(display);
  let finish!: (response: Response) => void;
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: "ephemeral", expiresAt: Date.now() + 12000 }))
    .mockResolvedValueOnce(new Response(new ReadableStream()))
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("once");
    const save = client.change({ action: "draft", id: "a", revision: 1, draftRevision: 1, draft: "Last edit", position: -1 });
    void save.catch(() => {});
    window.dispatchEvent(new Event("pagehide"));
    expect(display).toHaveBeenLastCalledWith("locked", "");
    expect(request.mock.calls[2]![1].signal.aborted).toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
    finish(new Response(null, { status: 204 }));
    await save;
    await vi.waitFor(() => expect(request.mock.calls[3]?.[0]).toBe("/v1/lock"));
  } finally { client.lock(); }
});
