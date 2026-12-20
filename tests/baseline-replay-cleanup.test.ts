import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { removeReplayRoot } from "../src/core/baseline/replay-cleanup.ts";

vi.mock("node:fs/promises", { spy: true });

test("removes the entire replay tree after a late write in data/state", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "replay-cleanup-"));
  const state = path.join(root, "data", "state");
  try {
    await mkdir(state, { recursive: true });
    vi.mocked(rm).mockImplementationOnce(async () => {
      await writeFile(path.join(state, "late.json"), "{}");
      throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY", path: state });
    });
    await removeReplayRoot(root);
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    vi.mocked(rm).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["ENOTEMPTY", 5],
  ["EACCES", 1]
] as const)("propagates persistent %s after %i attempts", async (code, attempts) => {
  const root = await mkdtemp(path.join(tmpdir(), "replay-cleanup-"));
  const failure = Object.assign(new Error(code), { code });
  try {
    vi.mocked(rm).mockReset().mockRejectedValue(failure);
    await expect(removeReplayRoot(root)).rejects.toBe(failure);
    expect(rm).toHaveBeenCalledTimes(attempts);
  } finally {
    vi.mocked(rm).mockReset();
    await rm(root, { recursive: true, force: true });
  }
});
