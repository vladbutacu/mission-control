import { expect, it, vi } from "vitest";
import { readIssueDependencies } from "../src/connectors/issue-dependencies.ts";
import { importGitlabIssues } from "../src/connectors/providers/gitlab.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = { provider: "gitlab" as const, project: "73", id: "1",
  url: "https://gitlab.com/group/one/-/issues/1" };
const link = (project: number, slug: string, iid: number, state: string, type: string) => ({
  project_id: project, iid, state, link_type: type, title: slug,
  web_url: `https://gitlab.com/group/${slug}/-/issues/${iid}`
});

it("reads directed links across projects and pages without conflating issue numbers", async () => {
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    expect(String(url)).toContain("/projects/73/issues/1/links");
    if (String(url).includes("page=2")) return Response.json([
      link(73, "one", 4, "opened", "blocks"), link(74, "two", 5, "opened", "relates_to")
    ]);
    return Response.json([link(74, "two", 1, "opened", "is_blocked_by"),
      link(73, "one", 2, "closed", "is_blocked_by")], { headers: { "x-next-page": "2" } });
  });
  const result = await readIssueDependencies(source, "fixture", fetcher);
  const { backlogReadiness } = await import("../src/connectors/issue-readiness.ts");
  expect(backlogReadiness({ ...source, dependencies: result }).cycle).toBe(false);
  expect(result).toEqual({ complete: true, blockers: [
    { id: "1", state: "open", title: "two", url: "https://gitlab.com/group/two/-/issues/1" },
    { id: "2", state: "closed", title: "one", url: "https://gitlab.com/group/one/-/issues/2" }
  ], blocking: [{ id: "4", state: "open", title: "one", url: "https://gitlab.com/group/one/-/issues/4" }] });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("fails closed on inaccessible or invalid links and interrupted pagination", async () => {
  const invalid = { ...link(74, "two", 1, "opened", "is_blocked_by"), web_url: "https://evil.example/issue/1" };
  const hidden = await readIssueDependencies(source, "fixture", async () => Response.json([invalid]));
  expect(hidden).toMatchObject({ blockers: [{ id: "", state: "inaccessible" }] });
  const fetcher = vi.fn<typeof fetch>(async url =>
    String(url).includes("page=2") ? new Response("", { status: 403 }) :
      Response.json([link(73, "one", 4, "opened", "blocks")], { headers: { "x-next-page": "2" } }));
  const failure = await readIssueDependencies(source, "fixture", fetcher);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(failure.complete).toBe(false);
});

it("fetches only the explicitly selected project without enumerating membership", async () => {
  const root = await mkdtemp(join(tmpdir(), "gitlab-selected-"));
  try {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v4/projects/73") return Response.json({ id: 73, path_with_namespace: "group/one" });
      if (path === "/api/v4/projects/73/issues") return Response.json([{ iid: 1, state: "opened", title: "Test",
        description: "Original", labels: ["MC"], priority: "P1", web_url: source.url }]);
      throw Error("Unexpected request");
    });
    const rows = await importGitlabIssues({ token: "fixture", projectsRoot: root, selectedProject: "73", fetchImpl: fetcher });
    expect(rows).toMatchObject([{ upstream: { project: "73", id: "1", description: "Original", labels: ["MC"], priority: "P1" } }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects a moved GitLab issue with the same project-local number", async () => {
  const { readIssueState } = await import("../src/connectors/issue-closure-provider.ts");
  await expect(readIssueState(source, "fixture", async () =>
    Response.json({ iid: 1, state: "opened" }))).rejects.toThrow(/confirm/i);
  const fetcher = async () => Response.json({ project_id: 74, iid: 1, state: "opened", title: "Other project" });
  await expect(readIssueState(source, "fixture", fetcher)).rejects.toThrow(/confirm/i);
});

it("detects cycles by full issue URL across projects with the same IID", async () => {
  const { markDependencyCycles } = await import("../src/connectors/issue-readiness.ts");
  const other = { ...source, project: "74", url: "https://gitlab.com/group/two/-/issues/1" };
  const fetcher = async (url: string | URL | Request) => Response.json([
    String(url).includes("/projects/73/") ? link(74, "two", 1, "opened", "is_blocked_by") :
      link(73, "one", 1, "opened", "is_blocked_by")
  ]);
  const inputs = await Promise.all([source, other].map(async upstream => ({
    upstream: { ...upstream, dependencies: await readIssueDependencies(upstream, "fixture", fetcher) }
  })));
  expect(markDependencyCycles(inputs).map(row => row.upstream.dependencies.cycle)).toEqual([true, true]);
});
