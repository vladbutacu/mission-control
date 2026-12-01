import { inferAgentFailureReason } from "../src/core/agents/provider-failure.ts";

describe("provider failure diagnostics", () => {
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
