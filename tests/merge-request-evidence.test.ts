import { expect, it, vi } from "vitest";
import { readChecks, summarizeReview } from "../src/core/merge-request/evidence.ts";
import type { MergeRequestReviewSnapshot } from "../src/core/merge-request/types.ts";

const head = "a".repeat(40);
const old = "b".repeat(40);
const repo = { host: "github.com" as const, slug: "acme/app" };
const snapshot: MergeRequestReviewSnapshot = { provider: "github", number: 2, state: "open", draft: false,
  headRevision: head, changesRequested: false, checkedAt: "2026-01-01", url: "https://github.com/acme/app/pull/2",
  reviews: [{ id: "5", reviewerId: "7", state: "approved", revision: old }] };

it.each(["github","gitlab"] as const)("distinguishes %s failures, missing checks, merge builds and stale approval", async provider => {
  const fetcher = vi.fn<typeof fetch>();
  const check = () => readChecks({ ...repo, host: provider === "github" ? "github.com" : "gitlab.com" },
    { ...snapshot, provider }, "test", fetcher);
  for (const failed of [false, true]) {
    fetcher.mockImplementation(async url => Response.json(provider === "github"
      ? String(url).includes("check-runs") ? { check_runs: [{ name: "Build", head_sha: head, status: "completed",
        conclusion: failed ? "failure" : "success", output: { text: "private" } }] } : { statuses: [] }
      : [{ sha: head, id: 8, name: "Build", status: failed ? "failed" : "success" }]));
    const result = await check();
    expect(result.state).toBe(failed ? "failed" : "passed");
    expect(JSON.stringify(result)).not.toContain("private");
    if (failed) expect(result.failures).toContain("Build");
  }
  fetcher.mockImplementation(async () => Response.json(provider === "github" ? { check_runs: [], statuses: [] } : []));
  expect((await check()).state).toBe("unavailable");
  expect(summarizeReview({}, snapshot).human).toBe("superseded");
  fetcher.mockImplementation(async () => new Response(null, { status: 429 }));
  await expect(check()).rejects.toThrow(/rate/i);
});

it("distinguishes a synthetic merge pipeline from head CI", async () => {
  const result = await readChecks({ host: "gitlab.com", slug: "group/app" }, { ...snapshot, provider: "gitlab" },
    "test", async () => Response.json([{ sha: old, ref: "refs/merge-requests/2/merge", status: "success" }]));
  expect(result.state).toBe("unavailable");
  expect(result.synthetic).toBe(old);
});

it("coalesces reads, preserves stale history on outage and rejects an old head after refresh", async () => {
  const { refreshEvidence } = await import("../src/core/merge-request/evidence-history.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const root = await mkdtemp(join(tmpdir(), "provider-history-"));
  try {
    await ensureHarnessRepository(root);
    const record = { repository: "github.com/acme/app", url: snapshot.url, head, checkedAt: snapshot.checkedAt,
      local: "passed", automated: "passed", human: "pending", trusted: "skipped", ci: { state: "passed", failures: [] } } as const;
    const load = vi.fn(async () => ({ ...record, ci: { ...record.ci, failures: [] as string[] } }));
    const refresh = (revision: string) => refreshEvidence(root, "one", snapshot.url, revision, load);
    await Promise.all([refresh(head), refresh(head)]);
    expect(load).toHaveBeenCalledTimes(1);
    load.mockRejectedValueOnce(Error("private message"));
    const outage = await refresh(head);
    expect(outage.error).toBeTruthy();
    expect(outage.history[0]?.head).toBe(head);
    expect(JSON.stringify(outage)).not.toContain("private message");
    let resolve!: (record: Awaited<ReturnType<typeof load>>) => void;
    const late = new Promise<Awaited<ReturnType<typeof load>>>(done => { resolve = done; });
    const first = await load();
    load.mockReturnValueOnce(late);
    const pending = refresh(head);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(4));
    load.mockResolvedValueOnce({ ...first, head: old });
    await refresh(old);
    resolve(first);
    expect((await pending).history[0]?.head).toBe(old);
  } finally { await rm(root, { force: true, recursive: true }); }
});

it("links failed checks only to the matching repository on the provider", async () => {
  const url = "https://github.com/acme/app/actions/runs/728";
  const checks = await readChecks(repo, snapshot, "test", async input => Response.json(String(input).includes("check-runs")
    ? { check_runs: [url, "https://other.invalid/private"].map(details_url => ({
      details_url, name: "test", head_sha: head, conclusion: "failure"
    })) } : { statuses: [] }));
  expect(checks.links).toEqual([url, null]);
});

it("shows failed GitLab jobs for the current pipeline", async () => {
  const calls: string[] = [];
  const checks = await readChecks({ host: "gitlab.com", slug: "group/app" }, { ...snapshot, provider: "gitlab" },
    "test", async input => {
      const url = String(input);
      calls.push(url);
      return Response.json(url.includes("/jobs") ? [
        { name: "Unit tests", status: "failed", web_url: "https://gitlab.com/group/app/-/jobs/42" }
      ] : [{ id: 8, sha: head, status: "failed" }]);
    });
  expect(calls.some(url => url.includes("/pipelines/8/jobs"))).toBe(true);
  expect(checks.failures).toEqual(["Unit tests"]);
  expect(checks.links).toEqual(["https://gitlab.com/group/app/-/jobs/42"]);
});

it("keeps GitLab approvals without a reviewed revision unverified in observation", async () => {
  const { createGitlabMergeRequestProvider } = await import("../src/core/merge-request/gitlab.ts");
  const provider = createGitlabMergeRequestProvider(async input => {
    const url = String(input);
    if (url.endsWith("/approvals")) return Response.json({ approved_by: [{ user: { id: 7 } }] });
    if (url.includes("/graphql")) return Response.json({ data: { project: { mergeRequest: { changeRequesters: { nodes: [] } } } } });
    return Response.json({ iid: 2, web_url: "https://gitlab.com/group/app/-/merge_requests/2", state: "merged",
      title: "Test", merge_commit_sha: old, merged_at: "2026-01-02T00:00:00Z", diff_refs: { head_sha: head } });
  });
  const result = await provider.getReviewSnapshot({ repo: { host: "gitlab.com", slug: "group/app" }, number: 2,
    includeUnattestedApprovals: true }, "test");
  expect(result.mergedAt).toBe("2026-01-02T00:00:00Z");
  expect(result.reviews[0]).toMatchObject({ state: "approved", revision: null });
  expect(summarizeReview({}, result).human).toBe("unavailable");
});
