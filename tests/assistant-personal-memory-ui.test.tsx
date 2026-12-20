// @vitest-environment happy-dom
/* global document, HTMLTextAreaElement, HTMLButtonElement, HTMLInputElement, KeyboardEvent */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { ProposalReview } from "../src/ui/features/assistant/viewer/personal-memory.tsx";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";

it("requires explicit confirmation and scopes edits to the selected memory", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const click = (name: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(row =>
      (row.getAttribute("aria-label") ?? row.textContent?.trim()) === name && !row.closest("dialog:not([open])"));
    expect(button, name).toBeDefined();
    button!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        proposal: { ref: "pending", kind: "fact", text: "Prefers mornings" },
        records: [{ ref: "saved", kind: "follow-up", text: "Review lunch", origin: "chat", at: 123456789 }],
      },
      chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    expect(root.textContent).toContain("Prefers mornings");
    expect(action).not.toHaveBeenCalled();
    await click("Save");
    expect(action).toHaveBeenCalledWith("confirm", "pending");
    await click("Cancel");
    expect(action).toHaveBeenCalledWith("cancel", "pending");
    await click("Memory");
    await click("List");
    await click("Complete");
    expect(action).toHaveBeenCalledWith("complete", "saved");
    await click("Edit Review lunch");
    const field = root.querySelector("dialog[open] textarea") as HTMLTextAreaElement;
    await act(async () => {
      field.value = "Review dinner";
      field.dispatchEvent(new Event("input"));
    });
    await click("Save correction");
    expect(action).toHaveBeenCalledWith("correct", "saved", "Review dinner");
    await click("Edit Review lunch");
    await click("Forget…");
    expect(action).not.toHaveBeenCalledWith("forget", "saved");
    await click("Forget");
    expect(action).toHaveBeenCalledWith("forget", "saved");
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("opens empty Memory from Today and keeps incoming proposals in chat", async () => {
  const root = document.createElement("div");
  const action = vi.fn();
  const show = (pending = false) => act(async () => render(h(PersonalReader, {
    initialPage: "today",
    profile: {
      dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [],
      ...(pending && { proposal: { ref: "proposal", kind: "preference" as const, replace: "old",
        previous: "Tea", text: "Coffee" } }),
    },
    chat: { turns: [], id: "current", draft: "Draft" }, change: vi.fn(), send: vi.fn(), clearChat: vi.fn(), act: action,
  }), root));
  try {
    await show();
    const memory = [...root.querySelectorAll<HTMLButtonElement>("header button")].find(button => button.textContent === "Memory");
    expect(memory).toBeDefined();
    act(() => memory!.click());
    expect(root.querySelector("h1")?.textContent).toBe("Memory");
    expect(root.textContent).toContain("No saved memories");
    await show(true);
    expect(root.querySelector("h1")?.textContent).toBe("Memory");
    expect(root.textContent).not.toContain("Coffee");
    expect(action).not.toHaveBeenCalled();
    act(() => root.querySelector<HTMLButtonElement>("header button")!.click());
    expect(root.querySelector("main")?.dataset["today"]).toBe("true");
  } finally { act(() => render(null, root)); }
});

it("filters confirmed records, links to the source chat and reviews replacements separately", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const change = vi.fn();
  const click = (name: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(row =>
      (row.getAttribute("aria-label") ?? row.textContent?.trim()) === name);
    expect(button, name).toBeDefined();
    button!.click();
  });
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        proposal: { ref: "proposal", kind: "preference", replace: "old", previous: "Tea", previousKind: "fact", text: "Coffee" },
        records: [
          { ref: "old", kind: "preference", text: "Tea", origin: "correction", at: 100, chatId: "source",
            history: [{ kind: "fact", at: 80, text: "Green tea" }] },
          { ref: "other", kind: "fact", text: "Breakfast at eight", origin: "chat", at: 110, chatId: "source" },
          { ref: "done", kind: "follow-up", text: "Order tea", origin: "chat", at: 130, completed: 140 },
        ],
      },
      chat: { turns: [], id: "current", draft: "Draft", conversations: [
        { id: "source", title: "Morning", revision: 1, draftRevision: 0, preview: "" },
      ] }, change, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    expect(root.querySelector(".proposal-review")?.textContent).toMatch(/Fact.*Tea.*Preference.*Coffee/);
    await click("Update");
    expect(action).toHaveBeenCalledWith("confirm", "proposal");
    await click("Memory");
    await click("List");
    expect(root.querySelector("dialog[open]")).toBeNull();
    expect(root.textContent).not.toContain("Coffee");
    expect(root.querySelector(".personal-memory .edit-row-hint")?.textContent).toContain("Morning");
    const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => { search.value = "Breakfast   at"; search.dispatchEvent(new Event("input")); });
    expect(root.textContent).toContain("Breakfast at eight");
    act(() => { search.value = " TEA "; search.dispatchEvent(new Event("input")); });
    expect(root.textContent).not.toContain("Breakfast at eight");
    expect(root.textContent).toContain("Order tea");
    const filter = root.querySelector("select")!;
    act(() => { filter.value = "preference"; filter.dispatchEvent(new Event("change")); });
    expect(root.textContent).not.toContain("Order tea");
    await click("Edit Tea");
    const detail = root.querySelector("dialog[open]")!;
    expect(detail.textContent).toContain("Green tea");
    expect(detail.textContent).toContain("Breakfast at eight");
    expect(detail.textContent).not.toContain("Order tea");
    expect(change).not.toHaveBeenCalled();
    await click("Morning");
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ action: "select", target: "source" }));
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("returns to the same draft and omits unavailable source chats", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const change = vi.fn();
  const action = vi.fn();
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        records: [{ ref: "one", kind: "fact", text: "Breakfast at eight", origin: "chat", at: 100, chatId: "gone" }],
      },
      chat: { turns: [], id: "current", draft: "Draft", conversations: [] },
      change, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    act(() => root.querySelector<HTMLButtonElement>(".memory-link")!.click());
    act(() => root.querySelector<HTMLButtonElement>('[data-view="List"]')!.click());
    act(() => root.querySelector<HTMLButtonElement>('[aria-label="Edit Breakfast at eight"]')!.click());
    expect(root.querySelector("dialog[open]")!.textContent).not.toContain("Original chat");
    act(() => root.querySelector<HTMLButtonElement>("dialog[open] .edit-dialog-close")!.click());
    act(() => root.querySelector<HTMLButtonElement>("header button")!.click());
    expect(root.querySelector<HTMLInputElement>(".composer input")!.value).toBe("Draft");
    expect(change).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("follows linked profiles in both directions and keeps every supporting memory editable", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const button = (label: string) => [...root.querySelectorAll("button")].find(row =>
    (row.getAttribute("aria-label") ?? row.textContent?.trim()) === label);
  const click = (label: string) => act(async () => {
    expect(button(label), label).toBeDefined();
    button(label)!.click();
  });
  const mira = { id: "one", name: "Mira" };
  const jules = { id: "two", name: "Jules" };
  const pair = { subject: mira, relation: "partner of", object: jules };
  const record = { kind: "fact" as const, origin: "chat" as const, at: 100, links: [pair], linkVersion: "original" };
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        records: [
          { ...record, ref: "a", text: "Mira and Jules are partners" },
          { ...record, ref: "b", text: "Jules is Mira’s partner" },
          { ...record, ref: "c", text: "The architect works at North Pier",
            links: [{ subject: { ...mira, id: "three" }, relation: "works at", object: { id: "four", name: "North Pier" } }] },
          { ...record, ref: "d", text: "Unlinked note", links: [] },
        ],
      },
      chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    await click("Memory");
    expect(button("Graph")?.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector(".edit-row")).toBeNull();
    expect(root.querySelector('[aria-label="Explore graph"]')).toBeNull();
    const items = [...root.querySelectorAll<HTMLButtonElement>(".graph-keys button")];
    expect(items.some(item => item.textContent?.includes("Unlinked note"))).toBe(true);
    expect(items.filter(item => item.textContent?.includes("partner of"))).toHaveLength(1);
    expect(items.filter(item => item.tabIndex === 0)).toEqual([items[0]]);
    const edge = items.find(item => item.textContent?.includes("partner of"))!;
    act(() => {
      items[0]!.focus();
      items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => { edge.focus(); edge.click(); });
    const panel = root.querySelector("section[aria-label='Memory details']")!;
    expect(panel.textContent).toContain("2 sources");
    await click("Jules");
    expect(panel.textContent).not.toContain("North Pier");
    await click("Mira");
    expect(panel.textContent).not.toContain("North Pier");
    expect(button("Edit Jules is Mira’s partner")).toBeDefined();
    await click("Edit Mira and Jules are partners");
    await click("Remove links");
    expect(action).toHaveBeenCalledWith("unlink", "a", "original");
    await click("Close details");
    await click("Reset view");
    expect(root.querySelector("section[aria-label='Memory details']")).toBeNull();
    await click("List");
    expect(root.querySelector(".memory-canvas")).toBeNull();
    expect(button("Edit Unlinked note")).toBeDefined();
    const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => { search.value = "partner of"; search.dispatchEvent(new Event("input")); });
    expect(button("Edit Jules is Mira’s partner")).toBeDefined();
    expect(root.textContent).not.toContain("Unlinked note");
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("isolates expired and conflicting memories until the user reviews them", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const record = { kind: "follow-up" as const, origin: "chat" as const, at: 100, links: [
    { subject: { id: "one", name: "Jules" }, relation: "attends", object: { id: "two", name: "Team dinner" } },
  ] };
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        records: [
          { ...record, ref: "old", text: "Book a table", review: "expired" },
          { ...record, ref: "clash", text: "Cancel dinner", review: "conflict" },
        ],
      },
      chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    act(() => root.querySelector<HTMLButtonElement>(".memory-link")!.click());
    act(() => root.querySelector<HTMLButtonElement>('[data-view="List"]')!.click());
    expect(root.querySelector(".personal-memory h2")?.textContent).toBe("Needs review");
    expect(root.textContent).toContain("May be outdated");
    expect(root.textContent).toContain("Possible conflict");
    expect(root.textContent).not.toContain("Team dinner");
    expect(root.querySelectorAll(".personal-memory .edit-row-aside")).toHaveLength(0);
    act(() => root.querySelector<HTMLButtonElement>('[aria-label="Edit Book a table"]')!.click());
    const detail = root.querySelector("dialog[open]")!;
    expect(detail.textContent).toContain("May be outdated");
    expect(detail.textContent).toContain("Forget…");
    expect(detail.textContent).not.toContain("Remove links");
    expect(action).not.toHaveBeenCalled();
    await act(async () => [...detail.querySelectorAll("button")].find(row => row.textContent === "Keep current")!.click());
    expect(action).toHaveBeenCalledWith("keep", "old");
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it.each(["add", "remove"] as const)("shows direction and source before confirming a link (%s)", async action => {
  const root = document.createElement("div");
  const handle = vi.fn();
  const link = { subject: { id: "s", name: "Jo" }, relation: "lives in", object: { id: "o", name: "Hill" } };
  try {
    await act(async () => render(h(ProposalReview, {
      timeZone: "UTC", act: handle,
      proposal: { ref: "review", kind: "fact", text: "Jo lives in Hill",
        connection: { action, source: "source", link, snapshot: "", created: [] } },
    }), root));
    expect(root.textContent).toContain("Jo → lives in → Hill");
    expect(root.textContent).toContain("Jo lives in Hill");
    const button = root.querySelector("button")!;
    expect(button.textContent?.trim()).toBe(action === "add" ? "Add connection" : "Remove connection");
    expect(handle).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(handle).toHaveBeenCalledWith("confirm", "review");
  } finally { act(() => render(null, root)); }
});
