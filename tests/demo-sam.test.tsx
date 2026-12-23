// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { SamDemo } from "../src/ui/demo/sam.js";

const root = document.createElement("div");
afterEach(() => render(null, root));

function choose(label: string) {
  const button = Array.from(root.querySelectorAll("button")).find(item => item.textContent === label);
  expect(button, label).toBeDefined();
  act(() => button!.click());
}

it("keeps a simulated reminder only after confirmation and clears it on reset", async () => {
  act(() => render(h(SamDemo, {}), root));
  expect(root.textContent).toContain("Design review");
  choose("Remind me to send notes");
  choose("Cancel");
  expect(root.textContent).not.toContain("Reminder set");
  choose("Remind me to send notes");
  choose("Confirm");
  choose("Show meeting hours");
  await vi.waitFor(() => expect(root.querySelector('[role="img"]')?.getAttribute("aria-label"))
    .toBe("Meeting hours this week"), { timeout: 5000 });
  expect(root.querySelector("summary")?.textContent).toBe("View data table");
  expect(root.querySelectorAll("tbody tr")).toHaveLength(5);
  expect(root.textContent).toContain("Reminder set");
  choose("Remove");
  expect(root.textContent).not.toContain("Reminder set");
  choose("Remind me to send notes");
  choose("Confirm");
  choose("Reset");
  expect(root.textContent).not.toContain("Reminder set");
  expect(root.textContent).toContain("Design review");
});
