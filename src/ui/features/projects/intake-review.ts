export type IntakeReviewPreference = "auto" | "plan_and_final";

export function intakeMessagePayload(
  body: string,
  attachmentIds: string[],
  reviewPreference: IntakeReviewPreference
): { body: string; attachmentIds?: string[]; reviewPreference?: "plan_and_final" } {
  return {
    body,
    ...(attachmentIds.length ? { attachmentIds } : {}),
    ...(reviewPreference === "plan_and_final" ? { reviewPreference } : {})
  };
}
