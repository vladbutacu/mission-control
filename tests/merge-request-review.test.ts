import { createGithubMergeRequestProvider } from "../src/core/merge-request/github.ts";
import { createGitlabMergeRequestProvider } from "../src/core/merge-request/gitlab.ts";
import { classifyForgeReview } from "../src/core/merge-request/reviews.ts";
import type { MergeRequestReviewSnapshot } from "../src/core/merge-request/types.ts";

describe("forge review snapshots", () => {
  it("does not mark a GitHub pull request ready when the forge head moved after review", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ number: 42, state: "open", draft: true, node_id: "PR_42", head: { sha: "new-head" } }));
    const provider = createGithubMergeRequestProvider(fetchImpl as typeof fetch);
    await expect(provider.markReady({
      repo: { host: "github.com", slug: "acme/app" }, number: 42, expectedHeadRevision: "reviewed-head"
    }, "fixture-token")).rejects.toThrow("The GitHub pull request is no longer open at the reviewed revision.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBeUndefined();
  });

  it("does not mark a GitLab merge request ready when the forge head moved after review", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ iid: 42, state: "opened", title: "Draft: Fixture", diff_refs: { head_sha: "new-head" } }));
    const provider = createGitlabMergeRequestProvider(fetchImpl as typeof fetch);
    await expect(provider.markReady({
      repo: { host: "gitlab.com", slug: "acme/app" }, number: 42, expectedHeadRevision: "reviewed-head"
    }, "fixture-token")).rejects.toThrow("The GitLab merge request is no longer open at the reviewed revision.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBeUndefined();
  });

  it("returns the GitHub head revision and latest human review identity", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/pulls/42")) {
        return new Response(JSON.stringify({
          number: 42,
          html_url: "https://github.com/acme/app/pull/42",
          state: "open",
          draft: false,
          head: { sha: "revision-2" }
        }), { status: 200 });
      }
      if (url.includes("/pulls/42/reviews?")) {
        return new Response(JSON.stringify([
          {
            id: 8,
            state: "APPROVED",
            commit_id: "revision-2",
            submitted_at: "2026-11-30T09:00:00.000Z",
            user: { id: 1, type: "User" }
          },
          {
            id: 9,
            state: "CHANGES_REQUESTED",
            commit_id: "revision-2",
            submitted_at: "2026-11-30T10:00:00.000Z",
            user: { id: 2, type: "User" }
          },
          {
            id: 10,
            state: "CHANGES_REQUESTED",
            commit_id: "revision-2",
            submitted_at: "2026-11-30T11:00:00.000Z",
            user: { id: 3, type: "Bot" }
          }
        ]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = createGithubMergeRequestProvider(fetchImpl as typeof fetch);
    const snapshot = await (provider as unknown as {
      getReviewSnapshot(input: { repo: { host: "github.com"; slug: string }; number: number }, token: string): Promise<unknown>
    }).getReviewSnapshot({ repo: { host: "github.com", slug: "acme/app" }, number: 42 }, "token");

    expect(snapshot).toMatchObject({
      state: "open",
      url: "https://github.com/acme/app/pull/42",
      number: 42,
      draft: false,
      headRevision: "revision-2",
      changesRequested: true,
      reviews: expect.arrayContaining([{
        id: "9",
        reviewerId: "2",
        state: "changes_requested",
        revision: "revision-2",
        submittedAt: "2026-11-30T10:00:00.000Z"
      }])
    });
  });

  it("reads paginated GitHub reviews before classifying a human request", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/pulls/42")) {
        return new Response(JSON.stringify({ number: 42, html_url: "https://github.com/acme/app/pull/42", state: "open", draft: false, head: { sha: "revision-2" } }), { status: 200 });
      }
      if (url.endsWith("/reviews?per_page=100")) {
        return new Response(JSON.stringify([]), { status: 200, headers: { Link: '<https://api.github.com/repos/acme/app/pulls/42/reviews?page=2&per_page=100>; rel="next"' } });
      }
      if (url.endsWith("/reviews?page=2&per_page=100")) {
        return new Response(JSON.stringify([{ id: 11, state: "CHANGES_REQUESTED", commit_id: "revision-2", user: { id: 9, type: "User" } }]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = createGithubMergeRequestProvider(fetchImpl as typeof fetch);
    const snapshot = await provider.getReviewSnapshot({ repo: { host: "github.com", slug: "acme/app" }, number: 42 }, "token");

    expect(snapshot.changesRequested).toBe(true);
    expect(snapshot.reviews[0]).toMatchObject({ id: "11", revision: "revision-2", state: "changes_requested" });
  });

  it("returns GitLab head SHA and draft state without inventing a review verdict", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/merge_requests/7")) {
        return new Response(JSON.stringify({
          iid: 7,
          web_url: "https://gitlab.com/acme/app/-/merge_requests/7",
          state: "opened",
          draft: true,
          title: "Draft: update app",
          diff_refs: { head_sha: "revision-3" }
        }), { status: 200 });
      }
      if (url.endsWith("/api/graphql")) {
        return new Response(JSON.stringify({ data: { project: { mergeRequest: { changeRequesters: { nodes: [] } } } } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = createGitlabMergeRequestProvider(fetchImpl as typeof fetch);
    const snapshot = await (provider as unknown as {
      getReviewSnapshot(input: { repo: { host: "gitlab.com"; slug: string }; number: number }, token: string): Promise<unknown>
    }).getReviewSnapshot({ repo: { host: "gitlab.com", slug: "acme/app" }, number: 7 }, "token");

    expect(snapshot).toMatchObject({
      state: "open",
      url: "https://gitlab.com/acme/app/-/merge_requests/7",
      number: 7,
      draft: true,
      headRevision: "revision-3",
      reviews: [],
      changesRequested: false
    });
  });

  it("marks ready only when current forge head, validated checks, and automated review share a revision", () => {
    const task = {
      id: "task-1",
      validatedAuthorRevision: { branch: "fix/task-1", revision: "revision-2", checks: "Mechanical checks passed (lint).", runId: "author-2" },
      automatedReviewRevision: { revision: "revision-2", runId: "review-2", decision: "approved" }
    } as never;
    const snapshot: MergeRequestReviewSnapshot = {
      provider: "github",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      state: "open",
      draft: false,
      headRevision: "revision-2",
      reviews: [],
      changesRequested: false,
      checkedAt: "2026-11-30T12:00:00.000Z"
    };

    expect(classifyForgeReview(task, snapshot)).toMatchObject({
      status: "ready",
      readiness: { revision: "revision-2", validatedRunId: "author-2", automatedReviewRunId: "review-2" }
    });
    expect(classifyForgeReview(task, { ...snapshot, headRevision: "revision-3" }).status).toBe("not_ready");
    expect(classifyForgeReview(task, { ...snapshot, draft: true }).status).toBe("not_ready");
  });

  it("does not auto-schedule unrevisioned GitLab change requests", () => {
    const task = {
      id: "task-2",
      validatedAuthorRevision: { branch: "fix/task-2", revision: "revision-4", checks: "Mechanical checks passed (lint).", runId: "author-4" },
      automatedReviewRevision: { revision: "revision-4", runId: "review-4", decision: "approved" }
    } as never;
    const snapshot: MergeRequestReviewSnapshot = {
      provider: "gitlab",
      number: 8,
      url: "https://gitlab.com/acme/app/-/merge_requests/8",
      state: "open",
      draft: false,
      headRevision: "revision-4",
      reviews: [{ id: null, reviewerId: "gid://gitlab/User/17", state: "changes_requested", revision: null }],
      changesRequested: true,
      checkedAt: "2026-11-30T12:00:00.000Z"
    };

    expect(classifyForgeReview(task, snapshot)).toMatchObject({
      status: "changes_requested_unverified",
      changesRequested: { reviewerIds: ["gid://gitlab/User/17"], revision: null, revisionAttested: false }
    });
  });
});
