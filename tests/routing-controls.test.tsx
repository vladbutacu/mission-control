import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import { SpendingPreferences } from "../src/ui/features/settings/agents/routing-preferences.tsx";

describe("routing controls", () => {
  it("disables metered spillover when extra spending is prohibited", () => {
    const html = renderToString(h(SpendingPreferences, { policy: { costPreference: "no-extra-spend", allowMetered: false } }));
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled/);
  });
});
