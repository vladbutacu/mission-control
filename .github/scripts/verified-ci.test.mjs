import assert from "node:assert/strict";
import { test } from "node:test";
import { verifiedCI } from "./verified-ci.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const merge = "c".repeat(40);
const push = "d".repeat(40);
const tree = "e".repeat(40);
const repo = { id: 1 };

function fixture() {
  const pr = { number: 7, merged_at: "2026-01-01", merge_commit_sha: push, base: { ref: "main", sha: base, repo },
    head: { ref: "feature", sha: head, repo: { id: 2 } } };
  const run = { head_sha: head, event: "pull_request", display_title: `CI PR 7 @ ${merge}`, status: "completed", conclusion: "success",
    path: ".github/workflows/ci.yml", id: 42 };
  const tested = { tree: { sha: tree }, parents: [{ sha: base }, { sha: head }] };
  const data = {
    [`commits/${push}/pulls`]: [pr],
    [`git/commits/${push}`]: { tree: { sha: tree }, parents: [{ sha: base }] },
    [`actions/workflows/ci.yml/runs?head_sha=${head}&event=pull_request&per_page=1`]: { workflow_runs: [run] },
    [`git/commits/${merge}`]: tested,
    "actions/runs/42/jobs": { jobs: [{ name: "check", conclusion: "success" }] },
  };
  return { data, pr, run, tested, verify: () => verifiedCI(path => data[path], push, base) };
}

test("a successful fork PR validates the identical squash tree", () => {
  assert.equal(fixture().verify(), 42);
});

test("a manual dispatch cannot mask the release PR result", () => {
  const { data, pr, run, verify } = fixture();
  pr.head = { ...pr.head, repo, ref: "changeset-release/main" };
  const dispatch = { ...run, event: "workflow_dispatch", head_branch: pr.head.ref, status: "queued" };
  data[`actions/workflows/ci.yml/runs?head_sha=${head}&per_page=1`] = { workflow_runs: [dispatch] };
  assert.equal(verify(), 42);
  dispatch.status = "completed";
  run.conclusion = "failure";
  assert.equal(verify(), false);
});

for (const [reason, change] of Object.entries({
  "direct push": f => f.data[`commits/${push}/pulls`].pop(),
  "unrelated PR": f => f.pr.merge_commit_sha = head,
  "different PR number": f => f.pr.number++,
  "old base": f => f.tested.parents[0].sha = head,
  "different head": f => f.tested.parents[1].sha = base,
  "different tree": f => f.tested.tree.sha = head,
  "multi-commit push": f => f.data[`git/commits/${push}`].parents[0].sha = head,
  "missing run": f => delete f.data[`actions/workflows/ci.yml/runs?head_sha=${head}&event=pull_request&per_page=1`],
  "failed run": f => f.run.conclusion = "failure",
  "cancelled run": f => f.run.conclusion = "cancelled",
  "different workflow": f => f.run.path = ".github/workflows/pages.yml",
  "skipped gate": f => f.data["actions/runs/42/jobs"].jobs[0].conclusion = "skipped",
  "missing gate": f => f.data["actions/runs/42/jobs"].jobs.pop(),
})) {
  test("require fresh CI for " + reason, () => {
    const f = fixture();
    change(f);
    assert.equal(f.verify(), false);
  });
}
