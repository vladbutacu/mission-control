// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLElement, HTMLButtonElement, HTMLDialogElement */
import { render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DetailsSheet } from "../src/ui/features/tasks/detail/workflow/panel/details-sheet.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

const task = {
  id: "task-1",
  title: "Add a queue limit",
  description: "Add a limit.\n\n---\nIntake rationale: It touches one module.",
  agent: "grok",
  source: "intake",
  links: [],
  targets: [],
  messages: [],
  createdAt: "2026-12-05T10:00:00.000Z",
  updatedAt: "2026-12-05T10:00:00.000Z"
} as unknown as HarnessTask;

let root: HTMLElement;

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" id="opener" onClick={() => setOpen(true)}>Request and details</button>
      <DetailsSheet task={task} open={open} usage={{ status: "loading", report: null }} onRefreshUsage={() => {}} onClose={() => setOpen(false)} />
    </div>
  );
}

const opener = () => root.querySelector<HTMLButtonElement>("#opener")!;
const dialog = () => root.querySelector<HTMLDialogElement>("dialog")!;

beforeEach(() => {
  // The reviews list reads the ticket history; no server runs here.
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ entries: [] }), { headers: { "content-type": "application/json" } }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => render(null, root));
  root.remove();
});

describe("ticket details sheet", () => {
  function mountOpen() {
    root = document.createElement("div");
    document.body.appendChild(root);
    act(() => render(<Harness />, root));
    opener().focus();
    act(() => opener().click());
  }

  it("moves focus into the sheet on open", () => {
    mountOpen();
    expect(dialog().open).toBe(true);
    expect(dialog().contains(document.activeElement)).toBe(true);
    expect(dialog().textContent).toContain("Why this workflow");
  });

  it("closes on Esc and returns focus to the header button", () => {
    mountOpen();
    act(() => {
      dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(opener());
  });

  it("closes when the browser closes it without a cancel event, and returns focus", () => {
    mountOpen();
    act(() => dialog().close());
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(opener());
  });
});
