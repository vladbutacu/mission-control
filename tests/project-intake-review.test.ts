import { intakeMessagePayload } from "../src/ui/features/projects/intake-review.ts";

describe("project intake review preference", () => {
  it("includes a selected plan review preference with the queued request", () => {
    expect(intakeMessagePayload("Add audit logging", ["attachment-1"], "plan_and_final")).toEqual({
      body: "Add audit logging",
      attachmentIds: ["attachment-1"],
      reviewPreference: "plan_and_final"
    });
  });

  it("leaves automatic review selection implicit", () => {
    expect(intakeMessagePayload("Fix typo", [], "auto")).toEqual({ body: "Fix typo" });
  });
});
