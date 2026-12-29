// @vitest-environment happy-dom
/* global document */
import { act } from "preact/test-utils";
import { h, render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { EngineeringSettings } from "../src/ui/features/assistant/viewer/engineering-settings.tsx";

const host = document.createElement("div");
document.body.append(host);
afterEach(() => { act(() => render(null, host)); });
function button(label: string) {
  const found = [...host.querySelectorAll("button")].find(el => el.textContent === label);
  if (!found) throw Error("Missing " + label);
  return found;
}
it("shows destination and fields before asking for a project grant", async () => {
  const control = vi.fn(async (command: { action: string; ref: string }) =>
    command.action === "preview" ? { ref: "challenge", name: "Allowed", destination: "Model", fields: ["Status"] } : null);
  await act(async () => render(h(EngineeringSettings, { settings: { destination: "Model",
    projects: [{ ref: "p1", name: "Allowed", granted: false }] }, control }), host));
  await act(async () => button("Review access").click());
  expect(host.textContent).toContain("Model");
  expect(host.textContent).toContain("Status");
  expect(control).toHaveBeenCalledTimes(1);
  await act(async () => button("Grant read access").click());
  expect(control).toHaveBeenLastCalledWith({ action: "confirm", ref: "challenge" });
});
