import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { test } from "node:test";

function list(...args) {
  return execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", ...args],
    { encoding: "utf8" }).trim().split("\n").sort();
}

test("unit and integration files partition the complete suite and focus reaches either", () => {
  const unit = list();
  const integration = list("--config", "vitest.integration.config.ts");
  const files = globSync("tests/**/*.test.{ts,tsx}").sort();
  assert.deepEqual([...unit, ...integration].sort(), files);
  const example = ["tests/assistant-memory-organizer.test.ts", "tests/workflow-worktrees.test.ts"];
  assert.ok(unit.includes(example[0]));
  assert.ok(integration.includes(example[1]));
  assert.deepEqual(list(...example), example);
});
