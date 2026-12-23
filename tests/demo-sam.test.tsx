// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { createSam } from "../src/ui/demo/backend/sam.js";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.js";

const root = document.createElement("div");
afterEach(() => render(null, root));

it("renders demo conversations and proposals through the dashboard's personal reader", async () => {
  const sam = createSam("https://example.test");
  const { chat } = sam.snapshot();
  await sam.change({ action: "select", target: chat!.conversations![1]!.id, id: chat!.id!, revision: 1 });
  act(() => {
    sam.subscribe(({ personal, chat }) => render(h(PersonalReader, {
      profile: personal!, chat: chat!, send: sam.send, change: sam.change, act: sam.act, clearChat: sam.clearChat
    }), root));
  });
  await vi.waitFor(() => expect(root.querySelector('[role="img"]')?.getAttribute("aria-label"))
    .toBe("Meeting hours this week"), { timeout: 5000 });
  expect(root.querySelector("summary")?.textContent).toBe("View data table");
  expect(root.querySelectorAll("tbody tr")).toHaveLength(5);
  await act(() => sam.send({ text: "Remind me to send notes" }));
  expect(root.querySelector(".proposal-review")?.textContent).toContain("Send the design review notes");
  expect(sam.snapshot().personal?.reminders).toHaveLength(1);
  await act(async () => root.querySelector<HTMLButtonElement>(".proposal-review button")!.click());
  expect(sam.snapshot().personal?.reminders).toHaveLength(2);
  expect(root.querySelector(".proposal-review")).toBeNull();
});

it("shares demo state between frames, isolates tabs and resets fictional data", async () => {
  const sam = createSam("https://example.test");
  const rail = vi.fn();
  const unsubscribe = sam.subscribe(rail);
  await sam.send({ text: "Remember that I like tea" });
  await sam.act("confirm", sam.snapshot().personal!.proposal!.ref);
  expect(rail.mock.lastCall?.[0].personal.records).toHaveLength(2);
  expect(createSam("https://example.test").snapshot().personal?.records).toHaveLength(1);
  await sam.send({ text: "Remind me" });
  await sam.act("cancel", sam.snapshot().personal!.proposal!.ref);
  expect(sam.snapshot().personal?.reminders).toHaveLength(1);
  await sam.act("remove-reminder", "agenda");
  expect(sam.snapshot().personal?.reminders).toHaveLength(0);
  unsubscribe();
  rail.mockClear();
  sam.reset();
  expect(rail).not.toHaveBeenCalled();
  expect(sam.snapshot().personal?.reminders).toHaveLength(1);
  expect(sam.snapshot().personal?.records).toHaveLength(1);
});

it("restores later turns when switching back to an earlier message version", async () => {
  const sam = createSam("https://example.test");
  await sam.send({ text: "First question" });
  const chat = sam.snapshot().chat!;
  const original = chat.turns.at(-1)!.id!;
  await sam.send({ text: "Second question" });
  await sam.change({ action: "draft", draft: "Unsent", position: 0, id: chat.id!, revision: 3, draftRevision: 2 });
  await sam.send({ text: "Changed question" }, { id: chat.id!, revision: 3, draftRevision: 3, edit: original });
  expect(sam.snapshot().chat).toMatchObject({ draft: "Unsent", draftRevision: 3 });
  const changed = sam.snapshot().chat!.turns.at(-1)!;
  expect(changed.versions).toEqual([original, changed.id]);
  await sam.change({ action: "version", target: original, id: chat.id!, revision: 4 });
  expect(sam.snapshot().chat!.turns.at(-1)?.text).toBe("Second question");
});

it("resumes the existing discussion and retains an edited reminder's time zone", async () => {
  const sam = createSam("https://example.test");
  const discuss = () => sam.change({ action: "discuss", target: "review", id: sam.snapshot().chat!.id!, revision: 1 });
  await discuss();
  const id = sam.snapshot().chat!.id!;
  await sam.change({ action: "draft", draft: "Notes", position: 0, id, revision: 1, draftRevision: 0 });
  await sam.change({ action: "new", id, revision: 1 });
  await discuss();
  expect(sam.snapshot().chat).toMatchObject({ id, draft: "Notes" });
  await sam.act("edit-reminder", "agenda", {
    date: "2030-01-01", time: "14:00", timeZone: "Europe/Paris", due: Date.parse("2030-01-01T13:00Z"),
    revision: 1, text: "Send agenda"
  });
  expect(sam.snapshot().personal?.reminders?.[0]?.timeZone).toBe("Europe/Paris");
});
