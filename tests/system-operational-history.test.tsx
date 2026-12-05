import { h } from "preact";
import { renderToString } from "preact-render-to-string";

import { ui } from "../src/ui/app/state.ts";
import type { AppState } from "../src/ui/app/types.ts";
import { OperationalHistory } from "../src/ui/features/system/operational-history.tsx";

describe("System operational history", () => {
  it("shows installation events and falls back to saved context when a task was deleted", () => {
    const previousData = ui.data;
    ui.data = {
      ...(previousData ?? {}),
      tasks: [],
      runs: [{ id: "run-12345678" }],
      connectors: {
        providers: [],
        connections: [{
          id: "connector-1", providerId: "github", status: "connected", authMethod: "token", connectedAt: "2026-12-01T10:00:00.000Z", config: {}
        }]
      }
    } as AppState;
    const snapshot = {
      pageSize: 50,
      nextCursor: "older",
      entries: [
        {
          id: "approval:1", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "plan_approved",
          outcome: "success", summary: "Approved the implementation plan.", taskId: "task-1",
          taskTitle: "Update the guide", taskExists: true
        },
        {
          id: "recovery:1", eventTime: "2026-12-01T09:00:00.000Z", actor: "system", action: "task_recovered",
          outcome: "interrupted", summary: "Marked an interrupted task for operator reconciliation.", taskId: "removed-task",
          taskTitle: "Removed task context", taskExists: false, runId: "run-12345678"
        },
        {
          id: "connector:1", eventTime: "2026-12-01T08:00:00.000Z", actor: "operator", action: "connector_disconnected",
          outcome: "success", summary: "Disconnected a provider connection.", taskId: "", taskTitle: "",
          targetId: "connector-1", targetTitle: "GitHub", taskExists: false
        }
      ]
    };

    let markup: string;
    try {
      markup = renderToString(h(OperationalHistory, { initialSnapshot: snapshot }));
    } finally {
      ui.data = previousData;
    }

    expect(markup).toContain("Activity history");
    expect(markup).toContain("Search activity history");
    expect(markup).toMatch(/<details class="system-disclosure history-details"><summary>More filters<\/summary>/);
    expect(markup).toContain("Apply filters");
    expect(markup).not.toContain("Clear filters");
    expect(markup).toContain("Update the guide");
    expect(markup).toContain("Removed task context · task deleted");
    expect(markup).toContain("Run run-1234");
    expect(markup).toContain('href="/api/runs/run-12345678/tail?since=0"');
    expect(markup).toContain("GitHub · connector settings");
    expect(markup).toContain("Load older history");
    expect(markup).not.toContain("merge-state-closed");
  });

  it("shows deleted connector targets without a broken settings link", () => {
    const markup = renderToString(h(OperationalHistory, {
      initialSnapshot: {
        pageSize: 50,
        nextCursor: null,
        entries: [{
          id: "connector:deleted", eventTime: "2026-12-01T08:00:00.000Z", actor: "operator", action: "connector_disconnected",
          outcome: "success", summary: "Disconnected a provider connection.", taskId: "", taskTitle: "",
          targetId: "removed-connector", targetTitle: "Removed GitHub", taskExists: false
        }]
      }
    }));

    expect(markup).toContain("Removed GitHub · connector removed");
  });

  it("keeps live run links and gives deleted runs readable context", () => {
    const previousData = ui.data;
    ui.data = { ...(previousData ?? {}), tasks: [], runs: [], connectors: { providers: [], connections: [] } } as AppState;
    let markup: string;
    try {
      markup = renderToString(h(OperationalHistory, {
        initialSnapshot: {
          pageSize: 50,
          nextCursor: null,
          entries: [{
            id: "run:deleted", eventTime: "2026-12-01T08:00:00.000Z", actor: "system", action: "task_recovered",
            outcome: "interrupted", summary: "Recovered a task after restart.", taskId: "removed-task", taskTitle: "Removed task",
            taskExists: false, runId: "run-deleted-12345678"
          }]
        }
      }));
    } finally {
      ui.data = previousData;
    }

    expect(markup).toContain("Run run-dele · run deleted");
    expect(markup).not.toContain('href="/api/runs/run-deleted-12345678/tail?since=0"');
  });

  it("keeps run links when run inventory is unavailable", () => {
    const previousData = ui.data;
    ui.data = undefined;
    let markup: string;
    try {
      markup = renderToString(h(OperationalHistory, {
        initialSnapshot: {
          pageSize: 50,
          nextCursor: null,
          entries: [{
            id: "run:unknown", eventTime: "2026-12-01T08:00:00.000Z", actor: "system", action: "task_recovered",
            outcome: "interrupted", summary: "Recovered a task after restart.", taskId: "task-live", taskTitle: "Task",
            taskExists: true, runId: "run-unknown-123456"
          }]
        }
      }));
    } finally {
      ui.data = previousData;
    }

    expect(markup).toContain('href="/api/runs/run-unknown-123456/tail?since=0"');
    expect(markup).not.toContain("run deleted");
  });
});
