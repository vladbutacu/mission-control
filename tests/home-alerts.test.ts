import { alertsView } from "../src/ui/features/home/notification-control.tsx";
import { isQueueCondition } from "../src/shared/provider-conditions.ts";
import { reviewEvents, reviewKind, reviewText } from "../src/ui/features/tasks/detail/workflow/panel/reviews.tsx";
import type { BrowserNotificationState } from "../src/ui/features/home/browser-notifications.ts";

const base: BrowserNotificationState = { enabled: false, permission: "default", coordinationAvailable: true };

describe("Home alerts switch", () => {
  it("draws one state per permission case", () => {
    expect(alertsView({ ...base, permission: "unsupported" })).toBe("hidden");
    expect(alertsView({ ...base, permission: "denied" })).toBe("blocked");
    expect(alertsView({ ...base, permission: "granted", coordinationAvailable: false })).toBe("blocked");
    expect(alertsView(base)).toBe("off");
    expect(alertsView({ ...base, permission: "granted", enabled: false })).toBe("off");
    expect(alertsView({ ...base, permission: "granted", enabled: true })).toBe("on");
  });
});

describe("Home tool warnings", () => {
  it("keeps read warnings visible until dismissed", () => {
    const entry = { state: "open", severity: "warning", read: true, reason: "authentication-failed",
      scope: { kind: "tool", toolId: "claude" } } as const;
    expect(isQueueCondition(entry)).toBe(true);
    expect(isQueueCondition({ ...entry, dismissed: true })).toBe(false);
  });

  it("queues only open warnings that ask something of the operator", () => {
    const entry = (state: string, severity: string) => ({ state, severity }) as Parameters<typeof isQueueCondition>[0];
    expect(isQueueCondition(entry("open", "critical"))).toBe(true);
    expect(isQueueCondition(entry("open", "warning"))).toBe(true);
    expect(isQueueCondition(entry("open", "info"))).toBe(false);
    expect(isQueueCondition(entry("resolved", "critical"))).toBe(false);
  });
});

describe("ticket Activity reviews", () => {
  it("keeps review events, newest first, without version words", () => {
    const event = (id: string, action: string, eventTime: string, summary: string) =>
      ({ id, action, eventTime, summary }) as Parameters<typeof reviewEvents>[0][number];
    const list = reviewEvents([
      event("a", "review_requested", "2026-12-01T10:00:00Z", "Plan v1 needs review"),
      event("b", "task_created", "2026-12-01T09:00:00Z", "Created"),
      event("c", "plan_approved", "2026-12-02T10:00:00Z", "Plan v2 approved")
    ]);
    expect(list.map((e) => e.id)).toEqual(["c", "a"]);
    expect(reviewText("Plan v2 needs review")).toBe("Plan needs review");
    type Ev = Parameters<typeof reviewKind>[0];
    expect(reviewKind({ kind: "forge" } as unknown as Ev)).toBe("review");
    expect(reviewKind({ kind: "artifact" } as unknown as Ev)).toBe("review");
    expect(reviewKind({ action: "plan_approved" } as unknown as Ev)).toBe("plan");
  });
});
