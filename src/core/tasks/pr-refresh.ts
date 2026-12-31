import { refreshTaskMergeState, type MergeRefreshOptions } from "./merge-tracking.ts";
import type { HarnessTask } from "../types.ts";

export function refreshTaskPr(root: string, task: HarnessTask, options: MergeRefreshOptions = {}) {
  return refreshTaskMergeState(root, task, { ...options, includeReview: true });
}
