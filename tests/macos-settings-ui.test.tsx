// @vitest-environment happy-dom
/* global document, window, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { MacosSettings } from "../src/ui/features/settings/macos.tsx";

const root = document.createElement("main");
document.body.appendChild(root);
afterEach(() => {
  act(() => render(null, root));
  vi.unstubAllGlobals();
});

it("shows pending changes and restores the actual status after failure", async () => {
  const stopped = { available: true, enabled: true, running: false };
  let fail!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { fail = resolve; });
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(stopped))
    .mockReturnValueOnce(pending).mockResolvedValueOnce(Response.json(stopped));
  vi.stubGlobal("fetch", fetchMock);
  act(() => render(h(MacosSettings, {}), root));
  await vi.waitFor(() => expect(root.textContent).toContain("Stopped"));
  act(() => root.querySelector("button")!.click());
  expect(root.textContent).toContain("Updating companion");
  expect(root.querySelector("button")?.disabled).toBe(true);
  fail(Response.json({ error: "Start failed" }, { status: 503 }));
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("Start failed"));
  expect(root.textContent).toContain("Stopped");
  expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ action: "start" });
});

it("ignores focus refresh while a change is pending", async () => {
  const stopped = { available: true, enabled: true, running: false };
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(stopped)).mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetchMock);
  act(() => render(h(MacosSettings, {}), root));
  await vi.waitFor(() => expect(root.textContent).toContain("Stopped"));
  act(() => root.querySelector("button")!.click());
  act(() => window.dispatchEvent(new Event("focus")));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  finish(Response.json({ ...stopped, running: true }));
  await vi.waitFor(() => expect(root.textContent).toContain("Running"));
});

it("keeps the shortcut draft and error if the save and status refresh both fail", async () => {
  const running = { available: true, enabled: true, running: true, shortcuts: { sam: 0, decisions: 0 } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(running))
    .mockResolvedValueOnce(Response.json({error:"Save unavailable"},{status:409})).mockRejectedValueOnce(Error("Refresh unavailable")));
  act(() => render(h(MacosSettings, {}), root));
  await vi.waitFor(() => expect(root.textContent).toContain("Sam shortcut"));
  act(() => root.querySelector<HTMLButtonElement>('[aria-label="Edit Sam shortcut"]')!.click());
  const select = root.querySelector("select")!;
  act(() => { select.value = "2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  act(() => root.querySelector<HTMLButtonElement>(".edit-dialog-footer .btn-primary")!.click());
  await vi.waitFor(() => expect(root.textContent).toContain("Save unavailable"));
  expect(root.querySelector("select")?.value).toBe("2");
});
