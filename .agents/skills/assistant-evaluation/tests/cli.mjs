import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { sample } from "../../evidence-verification/tests/sample.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "evaluation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "a"));
  mkdirSync(join(dir, "b"));
  sample(join(dir, "a"));
  return {
    dir,
    run: (...args) =>
      spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/run.mjs", import.meta.url)), ...args], {
        cwd: dir,
        encoding: "utf8",
        timeout: 5000,
      }),
  };
}

test("replays one run offline, exports a private inspector and excludes strategy from review packets", (t) => {
  const { dir, run } = fixture(t);
  const x = run("--case", "a", "--offline", "--report", "view.html", "--blind", "review.json");
  assert.equal(x.status, 0, x.stderr);
  assert.equal(JSON.parse(x.stdout).skipped, 1);
  assert.equal(JSON.parse(x.stdout).quiet, 1);
  assert.equal(JSON.parse(x.stdout).tokens, 30);
  const html = join(dir, "view.html");
  assert.match(readFileSync(html, "utf8"), /toy/);
  assert.equal(statSync(html).mode & 0o077, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, "review.json"))).length, 2);
  assert.doesNotMatch(readFileSync(join(dir, "review.json"), "utf8"), /first|strategy|pin|model|reviewer/);
  assert.equal(run("--case", "a", "--report", "view.html").status, 1);
});

test("rejects live mode, unsupported options, drift, wrong cases and corrupted inputs before exporting", (t) => {
  const { dir, run } = fixture(t);
  for (const args of [
    ["--live"],
    ["--case", "a", "--case", "a"],
    ["--case", "a", "--pin", "invalid"],
    ["--case", "a", "--review", "x"],
  ])
    assert.notEqual(run(...args).status, 0);
  sample(join(dir, "b"), { id: "other" });
  assert.equal(run("--case", "a", "--compare", "b").status, 1);
  writeFileSync(join(dir, "a/trace.jsonl"), "{}");
  assert.equal(run("--case", "a", "--report", "bad.html").status, 1);
  assert.throws(() => statSync(join(dir, "bad.html")));
});

test("compares matching inputs without interpreting the advice", (t) => {
  const { dir, run } = fixture(t);
  sample(join(dir, "b"), { strategy: "second", outcome: "suggest" });
  const x = run("--case", "a", "--compare", "b");
  assert.equal(x.status, 0, x.stderr);
  assert.equal(JSON.parse(x.stdout).comparison.suggestions, 1);
});

test("resumes one verified prefix and refuses altered evidence, comparison or invalid boundaries", (t) => {
  const { dir, run } = fixture(t);
  sample(join(dir, "b"), { strategy: "second" });
  const args = ["--case", "a", "--compare", "b"];
  const start = run(...args, "--through", "1", "--checkpoint", "step.json");
  assert.equal(start.status, 0, start.stderr);
  assert.equal(JSON.parse(start.stdout).steps, 1);
  assert.equal(JSON.parse(start.stdout).requests, 0);
  const resumed = run(...args, "--resume", "step.json");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).steps, 1);
  assert.equal(JSON.parse(resumed.stdout).requests, 1);
  assert.equal(run("--case", "a", "--resume", "step.json").status, 1);
  assert.equal(run(...args, "--through", "3").status, 1);
  sample(join(dir, "b"), { note: "altered", strategy: "second" });
  assert.equal(run(...args, "--resume", "step.json").status, 1);
});

test("first-suggestion mode excludes later ticks without hiding corruption", (t) => {
  const { dir, run } = fixture(t);
  const a = join(dir, "a");
  const save = (extra) =>
    sample(a, {
      outcome: "suggest",
      change({ receipt }) {
        receipt.trial.attempts.push({
          now: "2027-01-03T12:00:00.000Z",
          trigger: "tick",
          inputTokens: 0,
          outputTokens: 0,
          elapsedMs: 1,
          ...extra,
        });
      },
    });
  save({});
  const file = join(a, "steps.jsonl");
  const last = JSON.parse(readFileSync(join(a, "receipt.json"))).trial.attempts.at(-1);
  writeFileSync(file, readFileSync(file, "utf8") + JSON.stringify({ attempt: last }) + "\n");
  const first = run("--case", "a", "--first");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).steps, 2);
  assert.equal(JSON.parse(run("--case", "a").stdout).steps, 3);
  save({ error: "failed" });
  assert.equal(run("--case", "a", "--first").status, 1);
});
