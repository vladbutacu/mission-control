// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLElement */
import { readFileSync } from "node:fs";
import path from "node:path";
import { h, render } from "preact";
import { renderToString } from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach } from "vitest";
import { TaskMessagesThread } from "../src/ui/features/tasks/detail/thread.tsx";
import { StepChat } from "../src/ui/features/tasks/detail/workflow/panel/step-chat.tsx";
import type { HarnessMessage, HarnessTask } from "../src/ui/app/types.ts";

const now = "2026-12-05T12:00:00.000Z";
const mountedRoots: HTMLElement[] = [];

afterEach(() => {
  for (const root of mountedRoots.splice(0)) {
    act(() => render(null, root));
    root.remove();
  }
});

function message(id: string, author: HarnessMessage["author"], body: string): HarnessMessage {
  return { id, author, body, createdAt: now };
}

function task(messages: HarnessMessage[]): HarnessTask {
  return {
    id: "task-1",
    title: "Chat layout",
    description: "",
    agent: "codex",
    source: "manual",
    links: [],
    targets: [],
    messages,
    createdAt: now,
    updatedAt: now
  };
}

describe("ticket conversation", () => {
  it("keeps the final authored answer expanded when a system notice follows it", () => {
    const messages = [
      message("answer", "agent", `## Result\n\n${"Useful detail. ".repeat(36)}`),
      message("notice", "system", "Run finished")
    ];
    const html = renderToString(h(TaskMessagesThread, { task: task(messages), messages, showRunning: false }));
    const answer = html.slice(html.indexOf('data-message-id="answer"'), html.indexOf('data-message-id="notice"'));

    expect(answer).toContain("<h2>Result</h2>");
    expect(answer).not.toContain('class="collapsible-panel message-body" hidden');
  });

  it("collapses older long authored messages while leaving the latest answer readable", () => {
    const messages = [
      message("older", "agent", "Old details. ".repeat(45)),
      message("latest", "agent", `## Result\n\n${"Current detail. ".repeat(36)}`)
    ];
    const html = renderToString(h(TaskMessagesThread, { task: task(messages), messages, showRunning: false }));

    expect(html).toContain('data-message-id="older"');
    expect(html).toContain('class="collapsible-panel message-body" hidden');
    const latest = html.slice(html.indexOf('data-message-id="latest"'));
    expect(latest).toContain("<h2>Result</h2>");
    expect(latest).not.toContain('class="collapsible-panel message-body" hidden');
  });

  it("hides the Markdown summary while an expanded answer remains collapsible", () => {
    const messages = [message("latest", "agent", `## Result\n\n${"Current detail. ".repeat(36)}`)];
    const html = renderToString(h(TaskMessagesThread, { task: task(messages), messages, showRunning: false }));

    expect(html).toContain("<h2>Result</h2>");
    expect(html).not.toContain("collapsible-summary");
    expect(html).toContain('class="message-header message-collapse-trigger"');
  });

  it("top-aligns short history and keeps long markdown content inside the conversation width", () => {
    const css = readFileSync(path.join(process.cwd(), "src/ui/styles/task-detail.css"), "utf8");

    expect(css).toMatch(/\.tk-thread-in\s*\{[^}]*align-content:\s*start/s);
    expect(css).toMatch(/\.tk-thread \.message-body\s*\{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.tk-thread \.message-body\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(css).toMatch(/\.tk-thread \.message-body table\s*\{[^}]*width:\s*100%[^}]*table-layout:\s*fixed/s);
    expect(css).toMatch(/\.tk-thread \.message-header-main\s*\{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.tk-thread \.message-time\s*\{[^}]*flex:\s*0 0 auto/s);
    expect(css).toContain(".tk-thread .message-author.agent");
    expect(css).toContain(".tk-thread .message-author.system");
  });

  it("keeps the reading position when new messages arrive above it", () => {
    const root = document.createElement("div");
    mountedRoots.push(root);
    document.body.appendChild(root);
    const initialMessages = [{ ...message("one", "agent", "First"), stepId: "implement" }];
    const initialTask = task(initialMessages);
    act(() => render(h(StepChat, { task: initialTask, stepId: "implement", draft: "", onDraftChange: () => {} }), root));

    const thread = root.querySelector<HTMLElement>(".tk-thread")!;
    Object.defineProperty(thread, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(thread, "clientHeight", { configurable: true, value: 200 });
    thread.scrollTop = 100;
    act(() => thread.dispatchEvent(new Event("scroll")));

    const nextMessages = [...initialMessages, { ...message("two", "agent", "Second"), stepId: "implement" }];
    Object.defineProperty(thread, "scrollHeight", { configurable: true, value: 600 });
    act(() => render(h(StepChat, { task: task(nextMessages), stepId: "implement", draft: "", onDraftChange: () => {} }), root));

    expect(thread.scrollTop).toBe(100);
  });

  it("keeps following new messages while the reader is at the bottom", () => {
    const root = document.createElement("div");
    mountedRoots.push(root);
    document.body.appendChild(root);
    const initialMessages = [{ ...message("one", "agent", "First"), stepId: "implement" }];
    act(() => render(h(StepChat, { task: task(initialMessages), stepId: "implement", draft: "", onDraftChange: () => {} }), root));

    const thread = root.querySelector<HTMLElement>(".tk-thread")!;
    Object.defineProperty(thread, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(thread, "clientHeight", { configurable: true, value: 200 });
    thread.scrollTop = 300;
    act(() => thread.dispatchEvent(new Event("scroll")));

    const nextMessages = [...initialMessages, { ...message("two", "agent", "Second"), stepId: "implement" }];
    Object.defineProperty(thread, "scrollHeight", { configurable: true, value: 600 });
    act(() => render(h(StepChat, { task: task(nextMessages), stepId: "implement", draft: "", onDraftChange: () => {} }), root));

    expect(thread.scrollTop).toBe(600);
  });
});
