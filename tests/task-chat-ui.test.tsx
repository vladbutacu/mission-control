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
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { DEFAULT_HARNESS_SETTINGS } from "../src/core/settings.ts";
import { ChoiceEditor } from "../src/ui/features/settings/agents/ai-preferences.tsx";
import { ui } from "../src/ui/app/state.ts";
import { AgentModelRow } from "../src/ui/features/tasks/detail/workflow/panel/agent-dialog.tsx";
import type { RoutingDecisionView } from "../src/core/runs/routing-decision.ts";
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
  it("uses the eligible route when the saved preference points to Claude Code", () => {
    const ticket: HarnessTask = {
      ...task([]),
      stageAgentOverrides: { implement: "claude" },
      workflowRun: { workflowId: "code-feature", currentStepId: "implement", completedSteps: [], stepApprovals: {} }
    };
    const previousData = ui.data;
    const routing: RoutingDecisionView = {
      decision: {
        harness: "codex", modelPoolId: "gpt-6-luna", capability: "author",
        source: "optimizer-fallback", reason: "Claude Code disabled", provider: "openai",
        configuredModel: "gpt-6-luna", quotaState: "unknown", recordedAt: now,
        rejected: [{ toolId: "claude", modelPoolId: "claude-default", reason: "tool-disabled" }]
      }
    };
    try {
      ui.data = { agents: [{ id: "codex", displayName: "Codex" }, { id: "claude", displayName: "Claude Code" }] } as unknown as typeof ui.data;
      ui.data!.runs = [{
        id: "run-old", taskId: ticket.id, taskTitle: ticket.title, stepId: "implement",
        agent: "claude", status: "failed", startedAt: now, artifacts: [], modelPoolId: "claude-default"
      }];
      const chat = renderToString(h(StepChat, { task: ticket, stepId: "implement", routing, draft: "", onDraftChange: () => {} }));
      const row = renderToString(h(AgentModelRow, {
        task: ticket, stepId: "implement", routing, step: { kind: "agent_turn", agent: "claude", approval: "required" }
      }));
      expect(chat).toContain("Message Codex about Implement");
      expect(row).toContain("<b>Codex</b>");
      expect(row).toContain("gpt-6-luna");
      expect(row).not.toContain("<b>Claude Code</b>");

      ui.data!.runs = [{
        id: "run-1", taskId: ticket.id, taskTitle: ticket.title, stepId: "implement",
        agent: "codex", status: "running", startedAt: now, artifacts: []
      }];
      const liveTicket: HarnessTask = {
        ...ticket,
        runId: "run-1",
        activeSteeringAttempt: {
          runId: "run-1", stepId: "implement", phase: "open", followups: 1,
          repairReason: "This implementation attempt did not produce a new revision on the expected branch."
        }
      };
      const liveChat = renderToString(h(StepChat, {
        task: liveTicket, stepId: "implement", draft: "", onDraftChange: () => {}
      }));
      expect(liveChat).toContain("Message Codex about Implement");
      expect(liveChat).toContain("Codex is trying again");
      expect(liveChat).not.toContain("Claude Code");
    } finally {
      ui.data = previousData;
    }
  });

  it("lists external agents in the ticket and settings pickers", () => {
    const config = builtinAgentConfigBundle();
    const previousData = ui.data;
    const ticket = task([]);
    try {
      ui.data = { agents: config.tools, agentConfig: config } as unknown as typeof ui.data;
      const row = renderToString(h(AgentModelRow, {
        task: ticket, stepId: "implement", routing: null, step: { kind: "agent_turn", agent: "author", approval: "required" }
      }));
      const settings = renderToString(h(ChoiceEditor, {
        config, settings: DEFAULT_HARNESS_SETTINGS, operation: "intake", draft: {},
        change: () => {}, disabled: false
      }));
      for (const html of [row, settings]) {
        const firstSelect = html.slice(html.indexOf("<select"), html.indexOf("</select>"));
        expect(Array.from(firstSelect.matchAll(/<option[^>]*value="([^"]+)"/g), (match) => match[1]).slice(0, 2))
          .toEqual(["codex", "claude"]);
      }
    } finally {
      ui.data = previousData;
    }
  });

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

it("renders saved planning outcomes without leaking the transport envelope", () => {
  const messages = [
    message("draft", "agent", "### Planning turn 1\n\n" + JSON.stringify({
      outcome: "plan", content: "<proposed_plan>\n## Existing decoder\n\nReuse it.\n</proposed_plan>",
      references: ["decoder.ts"], scope: "unchanged", openDecision: null
    })),
    message("failed", "agent", '### Planning turn 2\n\n{"outcome":"failure","text":"Cannot read decoder.ts."}')
  ];
  const html = renderToString(h(TaskMessagesThread, { task: task(messages), messages, showRunning: false }));
  expect(html).toContain("<h2>Existing decoder</h2>");
  expect(html).toContain("Cannot read decoder.ts.");
  expect(html).not.toMatch(/outcome|proposed_plan|### Planning turn/);
});
