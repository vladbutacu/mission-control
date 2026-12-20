// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLTextAreaElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.js";

const root = document.createElement("main");
afterEach(() => {
  act(() => render(null, root));
  root.remove();
  vi.restoreAllMocks();
});

async function show(answer: string) {
  document.body.append(root);
  const send = vi.fn();
  const turn = Object.freeze({ id: "m", text: "**literal**", answer });
  await act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision: 1, turns: [turn] },
    send, change: vi.fn(), clearChat: vi.fn(),
  }), root));
  expect(send).not.toHaveBeenCalled();
  expect(root.querySelector(".question")?.textContent).toBe("**literal**");
  return root.querySelector(".reply")!;
}

it("formats saved replies and copies the original Markdown", async () => {
  const source = "**Plan**\n\n- One\n- Two\n";
  const answer = await show(source);
  expect(answer.querySelector("strong")?.textContent).toBe("Plan");
  expect(answer.querySelectorAll("ul li")).toHaveLength(2);
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await act(async () => answer.querySelector<HTMLButtonElement>('[aria-label="Copy reply"]')!.click());
  expect(copy).toHaveBeenCalledWith(source);
});

it("keeps raw HTML and images inert and makes link destinations visible", async () => {
  const answer = await show([
    '<img src="https://unsafe.invalid" onerror="alert(1)">',
    "<script>alert(1)</script>",
    "![image](https://unsafe.invalid) [bad](javascript:alert(1)) [relative](/settings)",
    "[Confirm](https://example.invalid/path) [bad](https://example.invalid@unsafe.invalid/)",
  ].join("\n\n"));
  expect(answer.querySelector("script,img,iframe,object,svg")).toBeNull();
  expect(answer.textContent).toContain("<script>");
  expect(answer.querySelectorAll("a")).toHaveLength(1);
  const link = answer.querySelector("a")!;
  expect(link.target).toBe("_top");
  expect(link.rel).toContain("noreferrer");
  expect(link.textContent).toContain("example.invalid");
});

it("renders rich blocks with keyboard-scrollable code and tables", async () => {
  const answer = await show([
    "# Summary", "> *Note*", "1. Read `this`", "```ts\nconst a = '<div>';\n```", "| A | B |\n|---|---|\n|1|2|",
  ].join("\n\n"));
  expect(answer.querySelector("h2")?.textContent).toBe("Summary");
  expect(answer.querySelector("blockquote em")?.textContent).toBe("Note");
  expect(answer.querySelector("ol li code")?.textContent).toBe("this");
  expect(answer.querySelector("pre[tabindex='0'] code")?.textContent).toBe("const a = '<div>';");
  expect(answer.querySelectorAll("[tabindex='0'] table th")).toHaveLength(2);
  expect(answer.querySelectorAll("td")).toHaveLength(2);
});

it("keeps plain text and offers selectable source when clipboard access fails", async () => {
  const source = "First line\nSecond line & third";
  const answer = await show(source);
  expect(answer.querySelector("p")?.textContent).toBe(source);
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(Error("blocked"));
  await act(async () => answer.querySelector<HTMLButtonElement>('[aria-label="Copy reply"]')!.click());
  const field = answer.querySelector<HTMLTextAreaElement>('[aria-label="Original reply"]')!;
  expect(field.readOnly).toBe(true);
  expect(field.value).toBe(source);
  expect(field.selectionEnd).toBe(source.length);
});

it("keeps a plain reply that resembles a link definition", async () => {
  const answer = await show("[status]: pending");
  expect(answer.querySelector(".reply-body")?.textContent).toBe("[status]: pending");
});

it("retains a zero-based list and multiline literal markup", async () => {
  const block = "<div>\n  Before\n  After\n</div>";
  const answer = await show("0. Prepare\n1. Finish\n\n" + block);
  expect.soft(answer.querySelector("ol")?.getAttribute("start")).toBe("0");
  expect(answer.querySelector("pre")?.textContent).toBe(block);
});

it("keeps literal status lines beside paragraphs while resolving Markdown references", async () => {
  const answer = await show("[status]: pending\n\nCheck [status] and read [the guide][doc].\n\n[doc]: https://example.invalid/guide");
  expect(answer.textContent).toContain("[status]: pending");
  expect(answer.querySelector("a")?.href).toBe("https://example.invalid/guide");
  expect(answer.textContent).not.toContain("[doc]:");
});
