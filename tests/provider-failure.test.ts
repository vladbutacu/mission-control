import { classifyProviderFailure, inferAgentFailureReason } from "../src/core/agents/provider-failure.ts";

describe("provider failure diagnostics", () => {
  it("classifies only precise quota evidence as exhausted credits", () => {
    expect(classifyProviderFailure("Your account has run out of credits.")).toEqual({ reason: "credits-exhausted" });
    expect(classifyProviderFailure("The prompt mentions credit card formatting.")).toBeUndefined();
    expect(classifyProviderFailure("unauthorized user name in transcript")).toBeUndefined();
    expect(classifyProviderFailure(JSON.stringify({ type: "error", code: "rate_limit_exceeded", message: "Try later" })))
      .toEqual({ reason: "rate-limited" });
    expect(classifyProviderFailure(JSON.stringify({ type: "error", code: "authentication_error", message: "Invalid API key" })))
      .toEqual({ reason: "authentication-failed" });
    expect(classifyProviderFailure("Anthropic usage endpoint returned 402")).toEqual({ reason: "credits-exhausted" });
    expect(classifyProviderFailure("The provider returned 401 items from this search.")).toBeUndefined();
    expect(classifyProviderFailure(JSON.stringify({ type: "error", code: "usage_limit_exceeded", reset_at: 1_798_900_000 })))
      .toEqual({ reason: "credits-exhausted", resetAt: "2027-01-02T14:26:40.000Z" });
  });

  it("reports Claude retry events when a deadline expires before terminal output", () => {
    const stdout = JSON.stringify({ type: "system", subtype: "api_retry", error_status: 429, error: "rate_limit" });
    expect(inferAgentFailureReason(stdout, "", "claude")).toBe("Claude API retry (HTTP 429).");
  });

  it("prioritizes the terminal provider error over retry events", () => {
    const stdout = [
      { type: "system", subtype: "api_retry", error_status: 529, error: "overloaded" },
      { type: "result", subtype: "error", is_error: true, errors: ["Provider failed after retrying."] }
    ].map((event) => JSON.stringify(event)).join("\n");
    expect(inferAgentFailureReason(stdout, "", "claude")).toBe("Provider failed after retrying.");
  });
});
