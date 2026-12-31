// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { api } from "../src/ui/data/api.ts";
import { requestRefresh } from "../src/ui/data/refresh.ts";
import { PrRefresh } from "../src/ui/features/tasks/detail/pr-refresh.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));
vi.mock("../src/ui/data/refresh.ts", () => ({ requestRefresh: vi.fn() }));

const task: HarnessTask = {
  id: "ticket", title: "Test", description: "", agent: "codex", source: "manual",
  links: [], targets: [], messages: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  mergeRequest: { provider: "github", number: 42, url: "https://github.com/acme/app/pull/42", state: "open" }
};
const root = globalThis.document.createElement("div");
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
afterEach(() => {
  render(null, root);
  vi.resetAllMocks();
});

it("refreshes on open, deduplicates rerenders and supports retry and manual refresh", async () => {
  let finish!: (value: { outcome: string }) => void;
  vi.mocked(api).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => render(h(PrRefresh, { task }), root));
  await act(async () => render(h(PrRefresh, { task: { ...task } }), root));
  expect(api).toHaveBeenCalledTimes(1);
  expect(root.querySelector("button")?.disabled).toBe(true);
  await act(async () => finish({ outcome: "unknown" }));
  await flush();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("last known state");
  vi.mocked(api).mockResolvedValueOnce({ outcome: "open" });
  await act(async () => root.querySelector("button")!.click());
  await flush();
  expect(api).toHaveBeenCalledTimes(2);
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(requestRefresh).toHaveBeenCalledTimes(2);
});

it("refreshes a replacement request and hides the control for merged work", async () => {
  vi.mocked(api).mockResolvedValue({ outcome: "open" });
  await act(async () => render(h(PrRefresh, { task }), root));
  await act(async () => render(h(PrRefresh, { task: { ...task, mergeRequest: {
    ...task.mergeRequest!, provider: "gitlab", number: 43, url: "https://gitlab.com/acme/app/-/merge_requests/43"
  } } }), root));
  expect(api).toHaveBeenCalledTimes(2);
  await flush();
  expect(root.textContent).toContain("Refresh MR status");
  await act(async () => render(h(PrRefresh, { task: { ...task, mergeRequest: { ...task.mergeRequest!, state: "merged" } } }), root));
  expect(root.querySelector("button")).toBeNull();
});
