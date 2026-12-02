import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { describe, expect, it } from "vitest";

import { WorkflowRoutingMigration } from "../src/ui/features/workflows/routing-migration.tsx";

describe("workflow routing migration UI", () => {
  it("requires an explicit preview before exposing apply controls", () => {
    const markup = renderToString(h(WorkflowRoutingMigration, {}));

    expect(markup).toContain("Automatic routing");
    expect(markup).toContain("Preview conversion");
    expect(markup).not.toContain("Apply 0 selected");
    expect(markup).toContain("Existing stage pins stay in place.");
  });
});
