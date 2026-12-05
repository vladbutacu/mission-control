// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLDialogElement */
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirm } from "../src/ui/overlays/confirm.ts";

let dialog: HTMLDialogElement;

afterEach(() => {
  dialog?.remove();
  vi.restoreAllMocks();
});

describe("confirmation dialog", () => {
  it("shows affected items as an escaped accessible list without hiding the actions", async () => {
    dialog = document.createElement("dialog");
    dialog.id = "confirmDialog";
    document.body.append(dialog);
    vi.spyOn(dialog, "showModal").mockImplementation(() => dialog.setAttribute("open", ""));
    vi.spyOn(dialog, "close").mockImplementation(() => dialog.removeAttribute("open"));

    const result = confirm({
      title: "Remove plugin?",
      message: "These workflows will lose a required skill:",
      listItems: ["Coding workflow", "<script>alert(1)</script>"]
    });

    expect(dialog.querySelector("[role=alertdialog]")?.getAttribute("aria-describedby")).toBe("confirmMessage confirmItems");
    expect([...dialog.querySelectorAll("#confirmItems li")].map((item) => item.textContent)).toEqual([
      "Coding workflow",
      "<script>alert(1)</script>"
    ]);
    expect(dialog.querySelector("#confirmItems script")).toBeNull();
    expect(dialog.querySelector("#confirmCancel")).not.toBeNull();
    expect(dialog.querySelector("#confirmOk")).not.toBeNull();

    (dialog.querySelector("#confirmOk") as HTMLButtonElement).click();
    await expect(result).resolves.toBe(true);
  });
});
