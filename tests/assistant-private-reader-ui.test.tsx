// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { Sources } from "../src/ui/features/assistant/viewer/sources.js";

it("keeps permission choices quiet until review and returns to the source list without session controls", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const control = vi.fn().mockResolvedValue({ effect: "Allow simulated Gmail.", review: "preview", expiresAt: Date.now() + 30000 });
  const click = async (label: string) => {
    const button = Array.from(root.querySelectorAll("button")).find(item =>
      (item.getAttribute("aria-label") ?? item.textContent) === label);
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
  };
  try {
    await act(async () => render(h(Sources, { control, rows: [{
      state: "active", ref: "account", label: "1 · Personal", google: { gmail: false, calendar: null, reauthorize: true },
    }] }), root));
    expect(root.textContent).not.toContain("Personal");
    await click("Manage sources");
    await click("Edit 1 · Personal");
    expect(root.querySelectorAll(".source-choices button")).toHaveLength(3);
    await click("Permissions");
    await click("Back to account");
    await click("Permissions");
    expect(root.textContent).toContain("Reauthorize");
    expect(root.textContent).not.toContain("Revoke access");
    expect(root.querySelectorAll(".apply")).toHaveLength(0);
    await click("Allow Gmail");
    expect(root.querySelectorAll(".apply")).toHaveLength(1);
    expect(control).toHaveBeenLastCalledWith({ op: "preview", ref: "account", action: "gmail" });
    await click("Cancel");
    expect(control).toHaveBeenLastCalledWith({ op: "cancel", review: "preview" });
    expect(root.querySelector(".source-nav")?.textContent).toBe("Back to account");
    await click("Back to account");
    await click("All sources");
    expect(root.querySelector(".source-nav")).toBeNull();
    expect(root.querySelector(".edit-row-btn")?.textContent).toContain("Personal");
  } finally { render(null, root); root.remove(); }
});
