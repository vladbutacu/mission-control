import { h } from "preact";
import { renderToString } from "preact-render-to-string";

import { ReviewInbox } from "../src/ui/features/home/review-inbox.tsx";

describe("Home review inbox", () => {
  it("shows read state, resolved requests, working task actions, and deleted task context", () => {
    const snapshot = {
        unreadCount: 1,
        totalCount: 2,
        pageSize: 50,
        nextCursor: "opaque-cursor",
        entries: [
          {
            id: "task-1:plan:2", taskId: "task-1", taskTitle: "Revise the plan", kind: "plan",
            eventTime: "2026-12-01T10:00:00.000Z", actor: "codex", action: "review_requested",
            summary: "Plan v2 needs review", outcome: "pending", read: false, taskExists: true
          },
          {
            id: "task-2:artifact:1", taskId: "task-2", taskTitle: "Deleted document", kind: "artifact",
            eventTime: "2026-12-01T09:00:00.000Z", actor: "grok", action: "review_requested",
            summary: "Deliverable v1 needs review", outcome: "resolved", read: true, taskExists: false
          }
        ]
    };
    const markup = renderToString(h(ReviewInbox, { initialSnapshot: snapshot }));
    expect(markup).toContain("Review inbox");
    expect(markup).toContain("1 unread");
    expect(markup).toContain("Mark as read");
    expect(markup).toContain('aria-label="Open task: Revise the plan"');
    expect(markup).toContain("Resolved");
    expect(markup).toContain("Deleted document · task deleted");
    expect(markup).toContain("Load older reviews");
  });
});
