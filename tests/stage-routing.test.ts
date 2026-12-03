import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { normalizeBundle } from "../src/core/agents/config/normalize.ts";
import { enrichRouteRequest } from "../src/core/agents/stage-routing.ts";
import { resolveInstalledToolIds } from "../src/core/agents/runtime/installed.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

describe("stage routing runtime eligibility", () => {
  let root = "";

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("keeps installation probes deterministic and treats an empty result as verified unavailable", async () => {
    const bundle = normalizeBundle({
      tools: [
        { id: "codex", command: "codex", adapter: "codex" },
        { id: "claude", command: "claude", adapter: "claude" }
      ],
      pools: [],
      profiles: []
    });
    const resolved = resolveInstalledToolIds(bundle.tools, "/fixture", (tool) => ({
      command: tool.id === "codex" ? "/fixture/bin/codex" : null
    }));
    expect(resolved).toEqual(new Set(["codex"]));

    root = await mkdtemp(path.join(tmpdir(), "harness-stage-routing-"));
    await ensureHarnessRepository(root);
    const request = await enrichRouteRequest(root, bundle, { role: "author" }, root, {
      installedToolIds: new Set(),
      unavailableToolIds: new Set()
    });
    expect(request.installedToolIds).toEqual(new Set());
    expect(request.supersededPoolIds).toEqual(new Set());

    const passed = await enrichRouteRequest(root, bundle, { role: "author" }, root, {
      installedToolIds: new Set(),
      unavailableToolIds: new Set(),
      supersededPoolIds: new Set(["claude-opus-4-8"])
    });
    expect(passed.supersededPoolIds).toEqual(new Set(["claude-opus-4-8"]));
  });
});
