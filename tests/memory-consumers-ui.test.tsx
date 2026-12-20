// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, Element, HTMLButtonElement, HTMLInputElement, KeyboardEvent */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryPanel } from "../src/ui/features/memory/page.tsx";
import { api } from "../src/ui/data/api.ts";
import { confirm } from "../src/ui/overlays/confirm.ts";

const note = { projectId: "a", id: "n+1", revision: 3, slug: "A/b+c", title: "Build policy", content: "Use a clean checkout." };
const root = document.createElement("div");
vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));
vi.mock("../src/ui/overlays/toast.ts", () => ({ toast: vi.fn() }));
vi.mock("../src/ui/overlays/confirm.ts", () => ({ confirm: vi.fn() }));
vi.mock("../src/ui/app/state.ts", () => ({
  ui: { data: { get memoryPages() { return [note]; }, projects: [{ id: "a", name: "Alpha" }] } }
}));

async function settle() {
  await act(() => new Promise<void>(resolve => setImmediate(resolve)));
}

function mount(projectId = "a") {
  if (!root.isConnected) document.body.appendChild(root);
  act(() => render(<MemoryPanel projectId={projectId} />, root));
}

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  vi.resetAllMocks();
});

it("opens the exact alias with the selected identity and revision", async () => {
  mount();
  vi.mocked(api).mockResolvedValue(note);
  await act(async () => root.querySelector<HTMLButtonElement>("[data-open-page]")!.click());
  await settle();
  expect(api).toHaveBeenCalledWith("/api/memory/pages/A%2Fb%2Bc?projectId=a&id=n%2B1&revision=3");
  expect(root.querySelector("dialog")?.textContent).toContain(note.content);
});

function enter(value: string) {
  const field = root.querySelector<HTMLInputElement>("#memSearch")!;
  field.focus();
  act(() => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  return field;
}

function action(label: string) {
  return [...root.querySelectorAll("button")].find(button =>
    (button.getAttribute("aria-label") ?? button.textContent).includes(label))!;
}

const hit = { ...note, sourceType: "memory", snippet: "Matched text" };
const evidence = { ...hit, title: "Test record", sourceType: "run" };

it("keeps evidence read-only and excludes other projects and superseded hits", async () => {
  mount();
  vi.mocked(api).mockResolvedValue([hit, evidence, { ...hit, title: "Foreign", projectId: "b" },
    { ...hit, title: "Stale", revision: 1 }]);
  enter("policy");
  await settle();
  expect(root.textContent).toContain("Test record");
  expect(root.textContent).not.toMatch(/Foreign|Stale/);
  expect(root.querySelectorAll("[data-open-page]")).toHaveLength(1);
  expect(root.querySelectorAll("[aria-label^=Remove]")).toHaveLength(1);
});

it("clears pending results without losing keyboard focus", async () => {
  mount();
  const request = Promise.withResolvers<unknown>();
  vi.mocked(api).mockReturnValueOnce(request.promise);
  const field = enter("policy");
  act(() => action("Clear").click());
  await act(async () => request.resolve([hit]));
  await settle();
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  expect(root.textContent).not.toMatch(/Searching|Matched text/);
});

it("invalidates pending previews when the project changes", async () => {
  mount();
  const request = Promise.withResolvers<unknown>();
  vi.mocked(api).mockReturnValueOnce(request.promise);
  act(() => root.querySelector<HTMLButtonElement>("[data-open-page]")!.click());
  mount("b");
  await act(async () => request.resolve(note));
  await settle();
  expect(root.querySelector("dialog[open]")).toBeNull();
  expect(root.textContent).not.toContain(note.title);
});

it("rebuilds only this project and ignores late replies after a new search", async () => {
  mount();
  const request = Promise.withResolvers<unknown>();
  vi.mocked(api).mockReturnValueOnce(request.promise).mockResolvedValueOnce([hit]);
  act(() => action("Rebuild").click());
  expect(api).toHaveBeenCalledWith("/api/memory/index/rebuild", { method: "POST", body: '{"projectId":"a"}' });
  enter("policy");
  await settle();
  await act(async () => request.resolve({ documents: [] }));
  await settle();
  expect(root.textContent).toContain(hit.snippet);
});

it("confirms before deleting the selected revision and refreshes after success", async () => {
  mount();
  vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  vi.mocked(api).mockResolvedValue(null);
  const refresh = vi.fn();
  document.addEventListener("harness:refresh", refresh, { once: true });
  await act(async () => action("Remove").click());
  await settle();
  expect(api).not.toHaveBeenCalled();
  await act(async () => action("Remove").click());
  await settle();
  expect(api).toHaveBeenCalledWith("/api/memory/pages/A%2Fb%2Bc?projectId=a&id=n%2B1&revision=3", { method: "DELETE" });
  expect(root.textContent).not.toContain(note.title);
  expect(refresh).toHaveBeenCalledOnce();
});

function fillNote(dialog: Element) {
  for (const [name, value] of Object.entries({ title: "Test", slug: "A/b+c", content: "exact\n", tags: "one, two" })) {
    const field = dialog.querySelector<HTMLInputElement>(`[name=${name}]`)!;
    field.value = value;
    act(() => field.dispatchEvent(new Event("input", { bubbles: true })));
  }
}

it("keeps a conflicting capture editable and refreshes only on success", async () => {
  mount();
  act(() => action("Capture").click());
  const dialog = root.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("Alpha");
  fillNote(dialog!);
  vi.mocked(api).mockRejectedValueOnce(new Error("Alias already in use")).mockResolvedValueOnce(note);
  const refresh = vi.fn();
  document.addEventListener("harness:refresh", refresh, { once: true });
  const submit = dialog!.querySelector<HTMLButtonElement>("[type=submit]")!;
  await act(async () => submit.click());
  expect(dialog!.querySelector("[role=alert]")?.textContent).toContain("Alias already in use");
  expect(refresh).not.toHaveBeenCalled();
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0]![1]?.body))).toEqual({
    title: "Test", slug: "A/b+c", content: "exact\n", tags: ["one", "two"], projectId: "a", type: "note"
  });
  await act(async () => submit.click());
  expect(refresh).toHaveBeenCalledOnce();
});

it("supports scoped capture, search and revision checks in the disposable demo", async () => {
  const { createDemoBackend } = await import("../src/ui/demo/backend/backend.ts");
  const demo = createDemoBackend();
  const projectId = demo.snapshot().projects![0]!.id;
  const draft = { title: note.title, content: note.content, slug: note.slug, projectId, type: "decision", tags: [] };
  const path = "/api/memory/pages";
  const request = { method: "POST", path, query: new URLSearchParams(), body: draft };
  expect(demo.handle(request).status).toBe(200);
  expect(demo.handle(request).status).toBe(409);
  const query = new URLSearchParams({ projectId, q: "policy" });
  const result = demo.handle({ ...request, method: "GET", path: "/api/memory/index/search", query });
  expect(result.json).toMatchObject([{ title: note.title, projectId, revision: 1 }]);
  const [{ id }] = result.json as [{ id: string }];
  const remove = { ...request, method: "DELETE", path: path + "/" + encodeURIComponent(note.slug), query };
  query.set("id", id);
  query.set("revision", "2");
  expect(demo.handle(remove).status).toBe(409);
  query.set("revision", "1");
  expect(demo.handle(remove).status).toBe(200);
  expect(demo.handle({ ...request, method: "GET", path: "/api/memory/index/search", query }).json).toEqual([]);
});

it("discards a late search after a newer search and after switching projects", async () => {
  mount();
  const first = Promise.withResolvers<unknown>();
  const last = Promise.withResolvers<unknown>();
  vi.mocked(api).mockReturnValueOnce(first.promise).mockResolvedValueOnce([hit]).mockReturnValueOnce(last.promise);
  enter("obsolete");
  enter("policy");
  await settle();
  first.resolve([evidence]);
  await settle();
  expect(root.textContent).toContain(hit.snippet);
  expect(root.textContent).not.toContain(evidence.title);
  enter("late");
  mount("b");
  last.resolve([hit]);
  await settle();
  expect(root.textContent).not.toContain(hit.snippet);
  expect(root.querySelector<HTMLInputElement>("#memSearch")?.value).toBe("");
});

it("closes a preview when the current note revision changes", async () => {
  mount();
  vi.mocked(api).mockResolvedValue({ ...note });
  act(() => action("Open").click());
  await settle();
  expect(root.querySelector("dialog[open]")).toBeTruthy();
  try {
    note.revision++;
    mount();
    expect(root.querySelector("dialog[open]")).toBeNull();
  } finally {
    note.revision--;
  }
});

it("rejects a preview with a different record id", async () => {
  mount();
  vi.mocked(api).mockResolvedValue({ ...note, id: "another" });
  act(() => action("Open").click());
  await settle();
  expect(root.querySelector("dialog[open]")).toBeNull();
});

it("clears search results on successful capture before state reload", async () => {
  mount();
  vi.mocked(api).mockResolvedValueOnce([hit]).mockResolvedValueOnce(note);
  enter("policy");
  await settle();
  expect(root.textContent).toContain(hit.snippet);
  act(() => action("Capture").click());
  const dialog = root.querySelector("dialog[open]")!;
  fillNote(dialog);
  act(() => dialog.querySelector<HTMLButtonElement>("[type=submit]")!.click());
  await settle();
  expect(api).toHaveBeenCalledTimes(2);
  expect(root.textContent).not.toContain(hit.snippet);
});

it("preserves keyboard input when a background refresh changes note versions", () => {
  mount();
  const field = root.querySelector<HTMLInputElement>("#memSearch")!;
  field.focus();
  field.value = "draft";
  act(() => field.dispatchEvent(new Event("input", { bubbles: true })));
  try {
    note.revision++;
    mount();
    expect(field.value).toBe("draft");
    expect(document.activeElement).toBe(field);
  } finally {
    note.revision--;
  }
});

it("preserves newer input after a delayed delete", async () => {
  mount();
  vi.mocked(confirm).mockResolvedValueOnce(true);
  const request = Promise.withResolvers<unknown>();
  vi.mocked(api).mockReturnValueOnce(request.promise);
  act(() => action("Remove").click());
  await settle();
  expect(api).toHaveBeenCalledOnce();
  const field = root.querySelector<HTMLInputElement>("#memSearch")!;
  field.focus();
  field.value = "next query";
  act(() => field.dispatchEvent(new Event("input", { bubbles: true })));
  await act(async () => request.resolve(null));
  await settle();
  expect(field.value).toBe("next query");
});

it("saves a titled note without making the author choose a slug or metadata", async () => {
  mount();
  act(() => action("Capture").click());
  const dialog = root.querySelector("dialog[open]")!;
  for (const [name, value] of Object.entries({ title: "Café launch plan", content: "exact\n" })) {
    const field = dialog.querySelector<HTMLInputElement>(`[name=${name}]`)!;
    field.value = value;
    act(() => field.dispatchEvent(new Event("input", { bubbles: true })));
  }
  vi.mocked(api).mockResolvedValue(note);
  await act(async () => dialog.querySelector<HTMLButtonElement>("[type=submit]")!.click());
  await settle();
  expect(api).toHaveBeenCalledOnce();
  const body = JSON.parse(String(vi.mocked(api).mock.calls[0]?.[1]?.body));
  expect(body).toMatchObject({ title: "Café launch plan", content: "exact\n", slug: "cafe-launch-plan", projectId: "a" });
});

it("keeps attribution out of summaries and preserves the exact body in the note", async () => {
  const overview = {
    ...note, tags: ["project", "auto"], type: "project",
    content: "## Context\n\nReferenced by task **Delivery**.\n\nKeep the gate clear.\n\n_Auto-captured 2026-01-02T08:00:00.000Z from task 1234 created_"
  };
  mount();
  const snippet = overview.content.replaceAll("\n", " ");
  vi.mocked(api).mockResolvedValueOnce([{ ...overview, snippet }]).mockResolvedValueOnce(overview);
  enter("delivery");
  await settle();
  const summary = action("Open Build policy");
  expect(summary.textContent).toContain("Keep the gate clear.");
  expect(summary.textContent).not.toMatch(/_Auto-captured|\*\*|## Context|project, auto/);
  await act(async () => summary.click());
  await settle();
  expect(root.querySelector("dialog .message-body")?.textContent).toEqual(overview.content);
});
