import type { ManagedRule } from "../shared/assistant-lifecycle.ts";
import { randomUUID } from "node:crypto";
import type { AutomationReply, RuleDraft } from "../shared/assistant-automation.ts";
import { previewPolicy } from "./inbox-policy.ts";
import { nextOccurrence } from "../core/time/recurrence.ts";

export type AutomationPlanner = (input: {
  message: string;
  previous: unknown;
  activity?: Pick<ManagedRule, "id" | "title" | "trigger" | "state" | "allowed"> | null;
  signal: AbortSignal;
}) => Promise<unknown>;

export function upcomingRuns({ days, time, zone }: RuleDraft["trigger"], now: number) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
  let instant = now;
  return Array.from({ length: 3 }, () => {
    instant = nextOccurrence({ kind: "local", days, time, zone }, instant);
    return { instant, label: format.format(instant) };
  });
}

function unsupported(reason: unknown): AutomationReply {
  if (reason === "connector") return { kind: "unsupported", reason: "That connector isn’t available. I can check linked Mission Control tickets." };
  if (reason === "command") return { kind: "unsupported", reason: "Automations can’t run commands." };
  return { kind: "unsupported", reason: "I can only preview private review reminders for linked Mission Control tickets." };
}

export function automationReply(value: unknown, scope: RuleDraft["scope"], now: number, zone: string): AutomationReply {
  if (!previewPolicy.allowed || !value || typeof value !== "object" || Array.isArray(value)) return unsupported(null);
  const { kind, field, reason, days, time } = value as Record<string, unknown>;
  const size = Object.keys(value).length;
  if (kind === "unsupported" && size === 2) return unsupported(reason);
  if (kind === "clarify" && size === 2 && (field === "owner" || field === "time")) {
    return { kind, continuation: randomUUID(), question: field === "owner"
      ? "Do you mean your own linked reviews?" : "What local time should I check?" };
  }
  if (kind !== "watch" || size !== 3 || (days !== "weekdays" && days !== "daily") ||
      typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return unsupported(null);
  if (!zone) return { kind: "clarify", continuation: randomUUID(), question: "Which time zone should I use?" };
  const trigger: RuleDraft["trigger"] = { days, time, zone };
  const runs = upcomingRuns(trigger, now).map(run => run.label);
  if (runs.length !== 3) return unsupported(null);
  return {
    kind: "preview", continuation: randomUUID(),
    draft: {
      version: 1, enabled: false, policyDigest: previewPolicy.policyDigest, source: "engineering.review-status",
      trigger, filter: "awaiting_review", action: "private.inbox", scope,
      preview: {
        source: "Mission Control review status",
        trigger: (days === "weekdays" ? "Weekdays" : "Every day") + " at " + time + " (" + zone + ")",
        condition: "Your linked ticket is waiting for review",
        action: "Notify you in your private Inbox",
        scope: "Your enrolled project · linked ticket " + scope.target.slice(0, 8),
        coverage: "I can track this linked Mission Control ticket. Add repository-wide access to cover other PRs.",
        runs,
      },
    },
  };
}
