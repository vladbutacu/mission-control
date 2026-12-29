// @vitest-environment happy-dom
/* global document */
import { act } from "preact/test-utils";
import { h, render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { EngineeringBriefing } from "../src/ui/features/assistant/viewer/engineering-briefing.tsx";

const host = document.createElement("div");
document.body.append(host);
afterEach(() => { act(() => render(null, host)); });
function button(label: string) {
  const match = [...host.querySelectorAll("button")].find(el => el.textContent === label);
  if (!match) throw Error("Missing " + label);
  return match;
}
it("separates a private sample from approval and discards a preview after changes", async () => {
  const control = vi.fn().mockResolvedValueOnce({ preview: { ref: "one", projects: ["Portal"], zone: "UTC",
    next: [1800000000000], expires: 1801000000000, limit: 50, destination: "Private Sam", model: "Local" } })
    .mockResolvedValueOnce({ sample: "Two pending reviews" });
  await act(async () => render(h(EngineeringBriefing, { control, settings: {
    projects: [{ id: "p", name: "Portal" }], schedules: [] } }), host));
  await act(async () => button("New briefing").click());
  const text = host.querySelector("textarea")!;
  await act(async () => {
    text.value = "Every weekday at 9am";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("input")!.click();
  });
  await act(async () => button("Preview schedule").click());
  expect(control).toHaveBeenLastCalledWith({ action: "preview", request: text.value, projects: ["p"] });
  expect(host.textContent).toContain("Private Sam");
  await act(async () => button("Run once").click());
  expect(host.textContent).toContain("Two pending reviews");
  expect(control).toHaveBeenLastCalledWith({ action: "sample", ref: "one" });
  await act(async () => host.querySelector("input")!.click());
  expect(host.textContent).not.toContain("Enable schedule");
  expect(host.textContent).not.toContain("Two pending reviews");
  expect(control).toHaveBeenCalledTimes(2);
});

it("routes a weekday briefing request from private Sam chat to editable review without running the model", async () => {
  const { PersonalReader } = await import("../src/ui/features/assistant/viewer/personal.tsx");
  const send = vi.fn();
  const control = vi.fn();
  const request = "Brief me every weekday at 9am on blocked tickets and pending reviews";
  await act(async () => render(h(PersonalReader, {
    profile: { dashboard: "http://127.0.0.1:4827", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [], reminders: [],
      briefings: { projects: [{ id: "p", name: "Portal" }], schedules: [] } },
    chat: { id: "chat", turns: [], draft: request, revision: 1, draftRevision: 1 },
    send, change: vi.fn(), clearChat: vi.fn(), briefings: control
  }), host));
  await act(async () => { host.querySelector(".composer form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(host.querySelector("textarea")?.value).toBe(request);
  expect(control).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
