export function resolveWorkflowStepId(stepIds: readonly string[], selectedStepId: string): string {
  return stepIds.includes(selectedStepId) ? selectedStepId : stepIds[0] ?? "";
}
