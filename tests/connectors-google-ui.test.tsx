// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global window, Window, document, HTMLSelectElement, HTMLButtonElement, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { ConnectorsPanel } from "../src/ui/features/connectors/page.tsx";
import { GoogleAccess } from "../src/ui/features/connectors/google-access.tsx";

const api = vi.hoisted(() => vi.fn());
const route = vi.hoisted(() => ({ query: new URLSearchParams("provider=google-calendar") }));
const catalog = vi.hoisted(() => ({ providers: [] as { id: string; displayName: string }[], connections: [] }));
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/app/router.js", () => ({ parseHash: () => route }));
vi.mock("@ui/app/state.js", () => ({ ui: { data: { connectors: catalog } } }));
vi.mock("@ui/overlays/toast.js", () => ({ toast: vi.fn(), errorToast: vi.fn() }));

it("opens Calendar directly and shares only the chosen shared calendar with the displayed Sam target", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const settings = {
    configured: true,
    accounts: [{ id: "a", providerId: "google-calendar", email: "me@example.test", calendars: [], shared: false }],
    sam: { model: "test-model", destination: "example.test", id: "destination" }
  };
  api.mockResolvedValue(settings).mockResolvedValueOnce(settings).mockResolvedValueOnce([
    { id: "own", label: "Personal", primary: true }, { id: "team", label: "Team", primary: false }
  ]).mockResolvedValueOnce(null);
  try {
    await act(async () => render(h(ConnectorsPanel, {}), host));
    catalog.providers = [{ id: "gmail", displayName: "Gmail" }, { id: "google-calendar", displayName: "Google Calendar" }];
    await act(async () => render(h(ConnectorsPanel, {}), host));
    await act(async () => Promise.resolve());
    expect(host.querySelector(".catalog-detail h2")?.textContent).toBe("Google Calendar");
    expect(api.mock.calls).toEqual([["/api/connectors/google"]]);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Edit Access"]')!.click());
    expect(api).toHaveBeenCalledWith("/api/connectors/google/accounts/a/calendars");
    await act(async () => Promise.resolve());
    const boxes = host.querySelectorAll<HTMLInputElement>('dialog input[type="checkbox"]');
    expect([...boxes].map(box => box.checked)).toEqual([false, false, false]);
    expect(host.querySelector("dialog")?.textContent).toContain("test-model");
    await act(async () => boxes[1]!.click());
    await act(async () => boxes[2]!.click());
    const monitor = host.querySelector<HTMLInputElement>("dialog input[name=monitor]")!;
    expect(monitor.checked).toBe(false);
    await act(async () => monitor.click());
    await act(async () => boxes[2]!.click());
    await act(async () => boxes[2]!.click());
    expect(host.querySelector<HTMLInputElement>("dialog input[name=monitor]")!.checked).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>("dialog .btn-primary")!.click());
    expect(api).toHaveBeenCalledWith("/api/connectors/google/accounts/a", {
      method: "PATCH", body: JSON.stringify({ calendarIds: ["team"], share: true, target: "destination" })
    });
  } finally {
    act(() => render(null, host));
    host.remove();
  }
});

it("opens the linked account's access controls once and never selects a replacement for a stale link", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const accounts = ["first", "second"].map(id => ({
    id, email: id + "@example.test", providerId: "gmail", calendars: [], shared: false,
  }));
  catalog.providers = [{ id: "gmail", displayName: "Gmail" }];
  const { CatalogSession } = await import("../src/ui/shared/components/catalog-session.ts");
  const session = new Map<string, unknown>();
  const show = async () => {
    api.mockReset().mockResolvedValue({ configured: true, accounts, sam: { id: "test", model: "acorn", destination: "example.test" } });
    await act(async () => render(h(CatalogSession.Provider, { value: session }, h(ConnectorsPanel, {})), host));
    await act(async () => Promise.resolve());
  };
  try {
    route.query = new URLSearchParams("provider=gmail&account=second");
    await show();
    expect(host.querySelector("dialog[open]")?.textContent).toContain("second@example.test");
    expect(host.querySelector("dialog[open]")?.textContent).toContain("acorn");
    await act(async () => host.querySelector<HTMLButtonElement>('dialog [aria-label="Close"]')!.click());
    await show();
    expect(host.querySelector("dialog[open]")).toBeNull();
    act(() => render(null, host));
    await show();
    const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Account"]')!;
    await act(async () => host.querySelector<HTMLButtonElement>('dialog [aria-label="Close"]')!.click());
    await act(async () => {
      picker.value = "first";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    act(() => render(null, host));
    await show();
    expect(host.querySelector("dialog[open]")?.textContent).toContain("second@example.test");
    act(() => render(null, host));
    accounts.pop();
    await show();
    expect(host.querySelector("dialog[open]")).toBeNull();
    expect(host.querySelector('[aria-label="Edit Access"]')).toBeNull();
    expect(api.mock.calls).toEqual([["/api/connectors/google"]]);
  } finally {
    route.query = new URLSearchParams("provider=google-calendar");
    act(() => render(null, host));
    host.remove();
  }
});

it("opens a detached Google sign-in tab in one click and falls back to a link when blocked", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const tab = { opener: window, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValueOnce(tab as unknown as Window).mockReturnValue(null);
  const url = "https://accounts.google.com/o/oauth2/v2/auth?state=fixture";
  catalog.providers = [{ id: "gmail", displayName: "Gmail" }];
  api.mockReset().mockImplementation(async (path: string) =>
    path.endsWith("/gmail/connect") ? { id: "attempt", url } : { configured: true, accounts: [] });
  try {
    await act(async () => render(h(ConnectorsPanel, {}), host));
    await act(async () => Promise.resolve());
    const signIn = () => host.querySelector<HTMLButtonElement>("button.google-sign-in")!;
    expect(signIn()?.querySelector("img")?.alt).toBe("Sign in with Google");
    await act(async () => {
      signIn().click();
      expect(tab.opener).toBeNull();
      expect(tab.location.replace).not.toHaveBeenCalled();
    });
    expect(tab.location.replace).toHaveBeenCalledWith(url);
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>(".connector-account-picker button")?.disabled).toBe(false));
    await act(async () => host.querySelector<HTMLButtonElement>(".connector-account-picker button")!.click());
    await vi.waitFor(() => expect(signIn()?.disabled).toBe(false));
    await act(async () => signIn().click());
    await act(async () => Promise.resolve());
    expect(host.querySelector(".connector-account-picker a")).toMatchObject({ href: url, rel: "noopener noreferrer" });
  } finally {
    open.mockRestore();
    act(() => render(null, host));
    host.remove();
    catalog.providers = [];
    api.mockClear();
  }
});

it("cancels a delayed sign-in if the user switches connectors before Google opens", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const tab = { opener: window, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  let resolve!: (value: { id: string; url: string }) => void;
  const waiting = new Promise(done => { resolve = done; });
  catalog.providers = [{ id: "gmail", displayName: "Gmail" }, { id: "google-calendar", displayName: "Google Calendar" }];
  api.mockReset().mockImplementation(async (path: string) =>
    path.endsWith("/google-calendar/connect") ? waiting : { configured: true, accounts: [] });
  try {
    await act(async () => render(h(ConnectorsPanel, {}), host));
    await act(async () => Promise.resolve());
    await act(async () => host.querySelector<HTMLButtonElement>(".google-sign-in")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-provider-id="gmail"]')!.click());
    await act(async () => resolve({ id: "abandoned", url: "https://accounts.google.com/o/oauth2/v2/auth?state=unused" }));
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(tab.close).toHaveBeenCalled();
    expect(api).toHaveBeenCalledWith("/api/connectors/google/pending/abandoned", { method: "DELETE" });
  } finally {
    open.mockRestore();
    act(() => render(null, host));
    host.remove();
    catalog.providers = [];
    api.mockClear();
  }
});

it("can stop monitoring when the calendar list fails to load", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  api.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce(null);
  try {
    await act(async () => render(h(GoogleAccess, {
      account: {
        id: "team", providerId: "google-calendar", email: "me@example.test", shared: true,
        calendars: [{ id: "saved", label: "Team", primary: false }], monitoring: { state: "gap" }
      },
      sam: { model: "test-model", destination: "example.test", id: "destination" },
      refresh: async () => {}
    }), host));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Edit Access"]')!.click());
    await act(async () => Promise.resolve());
    expect(host.textContent).toContain("Could not load calendars");
    await act(async () => host.querySelector<HTMLInputElement>("dialog input[name=monitor]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("dialog .btn-primary")!.click());
    expect(api).toHaveBeenCalledWith("/api/connectors/google/accounts/team", {
      method: "PATCH", body: JSON.stringify({ calendarIds: ["saved"], share: true, target: "destination", monitor: false })
    });
  } finally {
    act(() => render(null, host));
    host.remove();
  }
});

it("keeps Calendar write consent separate from Sam sharing and Gmail access", async () => {
  const host = document.createElement("div");
  const account = { id: "calendar", providerId: "google-calendar" as const, email: "me@example.test", shared: false,
    calendars: [{ id: "team", label: "Team", primary: false }], calendarMoveAccess: "off" as const };
  const refresh = vi.fn(async () => {});
  api.mockReset().mockImplementation((path: string) => path.endsWith("/calendars")
    ? Promise.resolve([{ id: "team", label: "Team", primary: false, writable: true }])
    : Promise.resolve({ id: "move", url: "https://accounts.google.com/o/oauth2/v2/auth" }));
  try {
    await act(async () => render(h(GoogleAccess, { account, sam: undefined, refresh }), host));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Edit Access"]')!.click());
    expect(host.textContent).toContain("update events across your calendars");
    expect(host.textContent).toContain("Sam still asks you to confirm each displayed move");
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("dialog button")]
      .find(button => button.textContent?.includes("Grant Calendar write access"))!.click());
    await act(async () => Promise.resolve());
    expect(api).toHaveBeenCalledWith("/api/connectors/google/accounts/calendar/calendar-move", { method: "POST", body: "{}" });
    expect(host.querySelector("a")?.href).toContain("accounts.google.com");
  } finally { act(() => render(null, host)); host.remove(); }
});

it("offers replacement of an unused imported Google client alongside sign-in", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  route.query = new URLSearchParams("provider=gmail");
  catalog.providers = [{ id: "gmail", displayName: "Gmail" }];
  api.mockReset().mockResolvedValue({ configured: true, canReplaceClient: true, accounts: [] });
  try {
    await act(async () => render(h(ConnectorsPanel, {}), host));
    await act(async () => Promise.resolve());
    expect(host.querySelector(".google-sign-in")).toBeTruthy();
    expect(host.textContent).toContain("Replace client JSON");
    const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
    const installed = { client_id: "correct", client_secret: "fixture" };
    Object.defineProperty(input, "files", { value: [{ text: async () => JSON.stringify({ installed }) }] });
    await act(async () => { input.dispatchEvent(new window.Event("change")); });
    expect(api).toHaveBeenCalledWith("/api/connectors/google/client", {
      method: "POST", body: JSON.stringify({ installed, replace: true }),
    });
  } finally {
    act(() => render(null, host));
    host.remove();
  }
});
