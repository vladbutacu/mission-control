import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { listOperationalHistory, recordOperationalEvent } from "../src/core/tasks/history.ts";

// Runs only in the CI musl job (Alpine), where the glibc module in target/native cannot load.
const onMusl = process.env["MC_EXPECT_MUSL"] === "1";

describe.skipIf(!onMusl)("native module on musl", () => {
  const roots: string[] = [];
  afterEach(async () => {
    delete process.env["MC_NATIVE_HISTORY"];
    delete process.env["MC_NATIVE_HISTORY_PATH"];
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("logs one line and the TypeScript scan still answers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mc-history-musl-"));
    roots.push(root);
    await ensureHarnessRepository(root);
    for (let i = 0; i < 3; i++) {
      await recordOperationalEvent(root, { id: `m-${i}`, eventTime: "2026-02-01T00:00:00.000Z", action: "x", outcome: "ok", summary: `S ${i}` });
    }
    const expected = await listOperationalHistory(root, {});

    process.env["MC_NATIVE_HISTORY"] = "1";
    process.env["MC_NATIVE_HISTORY_PATH"] = path.resolve(import.meta.dirname, "../target/native/mc-native.node");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await listOperationalHistory(root, {})).toEqual(expected);
      expect(await listOperationalHistory(root, {})).toEqual(expected);
      expect(expected.entries.map((entry) => entry.id)).toEqual(["m-2", "m-1", "m-0"]);
      const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("mc-native:"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("falls back to TypeScript: load error");
    } finally {
      warn.mockRestore();
    }
  });
});
