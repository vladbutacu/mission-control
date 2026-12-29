// @vitest-environment happy-dom
/* global document, HTMLInputElement */
import { act } from "preact/test-utils";
import { h, render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { KnowledgeSettings } from "../src/ui/features/assistant/viewer/knowledge-settings.tsx";

const host = document.createElement("div");
document.body.append(host);
afterEach(() => { act(() => render(null, host)); });
function button(label: string) {
  const found = [...host.querySelectorAll("button")].find(el => el.textContent?.trim() === label);
  if (!found) throw Error("Missing " + label);
  return found;
}
it("reviews source types and destination before granting separate access", async () => {
  const control = vi.fn(async () => ({ ref: "challenge", name: "Portal", destination: "Model", fields: ["Project notes", "Review outcomes"], mode: "read" }));
  await act(async () => render(h(KnowledgeSettings, { settings: { destination: "Model",
    projects: [{ ref: "p1", name: "Portal", read: false, write: false }] }, control }), host));
  expect(button("Review write access").disabled).toBe(true);
  await act(async () => button("Review read access").click());
  expect(control).toHaveBeenLastCalledWith({ action: "preview", projectId: "p1", mode: "read" });
  expect(host.textContent).toContain("Review outcomes");
  expect(control).toHaveBeenCalledTimes(1);
  await act(async () => button("Grant access").click());
  expect(control).toHaveBeenLastCalledWith({ action: "confirm", ref: "challenge" });
});

it("locks a correction to the reviewed namesake and hides draft fields until cancellation", async () => {
  const control = vi.fn().mockResolvedValue({ ref: "challenge", title: "Rollout", previous: "Before", body: "After", reason: "Correction" });
  await act(async () => render(h(KnowledgeSettings, { settings: { destination: "Model",
    projects: ["p1","p2"].map(ref => ({ ref, name: "Portal", read: true, write: true })) }, control }), host));
  const form = host.querySelector('[aria-label="Correct a project note"]')!;
  const fields = form.querySelectorAll<HTMLInputElement>("select,input,textarea");
  for (const [i, value] of ["p1","rollout","2","After","Correction"].entries()) {
    await act(async () => {
      fields[i]!.value = value;
      fields[i]!.dispatchEvent(new Event(i ? "input" : "change", { bubbles: true }));
    });
  }
  await act(async () => button("Review correction").click());
  expect(host.querySelector('[aria-label="Correct a project note"]')).toBeNull();
  expect(host.querySelector('[aria-label="Review correction"]')?.textContent).toContain("p1");
  await act(async () => button("Cancel").click());
  expect(host.querySelector('[aria-label="Review correction"]')).toBeNull();
});
