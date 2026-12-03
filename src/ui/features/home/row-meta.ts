import { liveness } from "@ui/app/state.js";
import { planWasRevised } from "@ui/app/task-status.js";
import type { HarnessTask } from "@ui/app/types.js";
import { mergeAttentionState, type AttentionSectionId } from "./selectors.js";

export interface RowMeta {
  /** One short phrase after the title: what is asked, in the app's own words. */
  label: string;
  /** Urgent phrases take the group colour and a warning mark. */
  hot: boolean;
}

/** The status phrase shown on a queue row. Pure, so tests pin the wording. */
export function rowMeta(task: HarnessTask, sectionId: AttentionSectionId): RowMeta {
  switch (sectionId) {
    case "plan_review":
      return { label: planWasRevised(task) ? "Revised plan" : "New plan", hot: false };
    case "artifact_review":
      return { label: "Ready to review", hot: false };
    case "forge_review": {
      const state = task.forgeReview?.status;
      const number = task.forgeReview?.number ?? task.mergeRequest?.number;
      if (state === "changes_requested_unverified") return { label: "Changes requested · revision unverified", hot: true };
      if (state === "changes_requested_stale") return { label: "Changes requested on a previous revision", hot: false };
      if (state === "unknown") return { label: "Could not verify pull request", hot: true };
      if (state === "changes_requested") return { label: "Changes requested", hot: true };
      return { label: number ? `Pull request #${number} ready` : "Ready for review", hot: false };
    }
    case "merge": {
      const state = mergeAttentionState(task);
      return { label: state.label, hot: state.tone === "closed" };
    }
    case "stalled":
      return { label: liveness(task)?.text ?? "Stalled", hot: true };
    case "blocked":
      return { label: task.blockedReason?.trim() || "Blocked", hot: true };
    case "resumable":
      return { label: task.pausedAt ? "Paused" : "Interrupted", hot: false };
    default:
      return { label: "Agent asked a question", hot: false };
  }
}
