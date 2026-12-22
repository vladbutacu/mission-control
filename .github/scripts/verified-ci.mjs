import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A squash changes the commit ID. Compare the tree GitHub actually tested and both merge parents.
export function verifiedCI(get, push, before) {
  const pr = get(`commits/${push}/pulls`).find(row =>
    row.merged_at && row.merge_commit_sha === push && row.base.ref === "main" && row.base.sha === before);
  if (!pr) return false;
  const merged = get(`git/commits/${push}`);
  if (merged.parents.length !== 1 || merged.parents[0].sha !== before) return false;

  const head = pr.head.sha;
  const run = get(`actions/workflows/ci.yml/runs?head_sha=${head}&per_page=1`)?.workflow_runs[0];
  if (!run || run.head_sha !== head || run.path !== ".github/workflows/ci.yml" ||
      run.status !== "completed" || run.conclusion !== "success") return false;

  let tested;
  if (run.event === "pull_request") {
    const match = /^CI PR (\d+) @ ([0-9a-f]{40})$/.exec(run.display_title);
    if (!match || Number(match[1]) !== pr.number) return false;
    tested = get(`git/commits/${match[2]}`);
    if (tested.parents.length !== 2 || tested.parents[1].sha !== head) return false;
  } else if (run.event === "workflow_dispatch" && run.head_branch === "changeset-release/main" &&
      pr.head.ref === run.head_branch && pr.head.repo?.id === pr.base.repo.id) {
    tested = get(`git/commits/${head}`);
    if (tested.parents.length !== 1) return false;
  } else return false;

  if (tested.parents[0].sha !== before || tested.tree.sha !== merged.tree.sha) return false;
  const gate = get(`actions/runs/${run.id}/jobs`).jobs.find(job => job.name === "check");
  return gate?.conclusion === "success" && run.id;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY, GITHUB_SHA, BEFORE, GITHUB_OUTPUT } = process.env;
  const get = path => JSON.parse(execFileSync("gh", ["api", `repos/${GITHUB_REPOSITORY}/${path}`], { encoding: "utf8" }));
  let run;
  try {
    run = verifiedCI(get, GITHUB_SHA, BEFORE);
  } catch (error) {
    console.warn("Could not verify prior CI:", error.message);
  }
  console.log(run ? `Verified the merged tree against CI run ${run}.` : "Running fresh CI for this commit.");
  appendFileSync(GITHUB_OUTPUT, `verified=${Boolean(run)}\n`);
}
