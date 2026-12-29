// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/ui/data/api.ts";
import { errorToast } from "../src/ui/overlays/toast.ts";
import { navigate } from "../src/ui/app/router.ts";
import { startToolConditions, openToolConditions } from "../src/ui/features/home/tool-conditions.ts";
import { ToolsGroup, useToolConditions } from "../src/ui/features/home/tool-rows.tsx";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));
vi.mock("../src/ui/overlays/toast.ts", () => ({ errorToast: vi.fn() }));
vi.mock("../src/ui/app/router.ts", () => ({ navigate: vi.fn() }));

const root = document.createElement("div");
const entry = {
  id: "pin", lastSeenAt: "2026-12-10T12:00:00Z", summary: "Review model pin",
  state: "open", severity: "warning", read: false, suggestedAction: { label: "Review" }, scope: {}
};
function Queue() {
  return h(ToolsGroup, { entries: useToolConditions() });
}
async function show() {
  vi.mocked(api).mockResolvedValue({ entries: [entry] });
  await act(async () => {
    startToolConditions();
    document.dispatchEvent(new Event("harness:state-applied"));
    render(h(Queue, {}), root);
  });
}
const dismiss = () => root.querySelector<HTMLButtonElement>('button[aria-label="Dismiss Review model pin"]');
afterEach(() => {
  render(null, root);
  vi.resetAllMocks();
});

it("dismisses only the displayed occurrence and ignores an older pending refresh", async () => {
  await show();
  expect(dismiss()).toBeTruthy();
  expect(dismiss()!.parentElement!.closest("button")).toBeNull();
  let resolve!: (value: unknown) => void;
  vi.mocked(api).mockReturnValueOnce(new Promise((done) => { resolve = done; }))
    .mockResolvedValueOnce({ dismissed: true }).mockRejectedValueOnce(new Error("offline"));
  document.dispatchEvent(new Event("harness:state-applied"));
  await act(async () => { dismiss()!.click(); });
  expect(api).toHaveBeenCalledWith("/api/provider-conditions/dismiss", {
    method: "POST", body: JSON.stringify({ id: "pin", lastSeenAt: entry.lastSeenAt })
  });
  expect(navigate).not.toHaveBeenCalled();
  await act(async () => { resolve({ entries: [entry] }); });
  expect(openToolConditions()).toEqual([]);
  expect(dismiss()).toBeNull();
});

it("refreshes the dismissal timestamp after a conflict and leaves opening available", async () => {
  await show();
  const original = dismiss();
  const lastSeenAt = "2026-12-11T12:00:00Z";
  vi.mocked(api).mockRejectedValueOnce(new Error("Warning changed")).mockResolvedValueOnce({ entries: [{ ...entry, lastSeenAt }] });
  await act(async () => { dismiss()!.click(); });
  expect(errorToast).toHaveBeenCalledWith("Warning changed");
  await vi.waitFor(() => expect(dismiss()?.disabled).toBe(false));
  expect(dismiss()).not.toBe(original);
  vi.mocked(api).mockRejectedValueOnce(new Error("offline"));
  await act(async () => { dismiss()!.click(); });
  expect(api).toHaveBeenCalledWith("/api/provider-conditions/dismiss", {
    method: "POST", body: JSON.stringify({ id: "pin", lastSeenAt })
  });
  await act(async () => { root.querySelector<HTMLButtonElement>(".queue-row")!.click(); });
  expect(api).toHaveBeenCalledWith("/api/provider-conditions/read", { method: "POST", body: JSON.stringify({ episodeIds: ["pin"] }) });
  expect(navigate).toHaveBeenCalledWith("settings");
});

it("applies a completed queue refresh while a newer one is still loading", async () => {
  await show();
  let finish!: (value: unknown) => void;
  vi.mocked(api).mockResolvedValueOnce({ entries: [] })
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {
    document.dispatchEvent(new Event("harness:state-applied"));
    document.dispatchEvent(new Event("harness:state-applied"));
  });
  try { await vi.waitFor(() => expect(dismiss()).toBeNull()); }
  finally { await act(async () => { finish({ entries: [] }); }); }
});

it("keeps critical and stage-blocking warnings actionable without a dismiss control", async () => {
  vi.mocked(api).mockResolvedValue({ entries: [
    { ...entry, severity: "critical" },
    { ...entry, id: "stage", severity: "warning", reason: "stage-blocked", scope: { kind: "stage" } }
  ] });
  await act(async () => {
    startToolConditions();
    document.dispatchEvent(new Event("harness:state-applied"));
    render(h(Queue, {}), root);
  });
  await vi.waitFor(() => expect(root.querySelectorAll(".queue-row")).toHaveLength(2));
  expect(dismiss()).toBeNull();
  expect(root.querySelectorAll(".backlog-details")).toHaveLength(2);
});
