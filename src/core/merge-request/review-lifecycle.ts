interface MergeState {
  state?: string;
  mergedAt?: string;
}

export function mergeWasConfirmed(mergeRequest: MergeState | undefined): boolean {
  return mergeRequest?.state === "merged" || Boolean(mergeRequest?.mergedAt);
}

export function forgeReviewIsInactive(task: { mergeRequest?: MergeState; resolution?: string }): boolean {
  return task.resolution === "cancelled" || task.mergeRequest?.state === "closed" || mergeWasConfirmed(task.mergeRequest);
}
