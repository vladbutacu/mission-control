import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { importGithubIssues } from "../src/connectors/providers/github.ts";
import { importGitlabIssues } from "../src/connectors/providers/gitlab.ts";
import type { IssuePosition } from "../src/connectors/providers/resource-pages.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "issue-resume-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it.each(["github", "gitlab"] as const)("%s resumes issues within the last repository", async provider => {
  let position: IssuePosition | undefined;
  let coverage: { complete: boolean } | undefined;
  const fetchImpl: typeof fetch = async target => {
    const url = new URL(String(target));
    if (!url.pathname.endsWith("/issues")) return Response.json([
      { id: 1, full_name: "org/repo", owner: { login: "org" }, name: "repo", path_with_namespace: "org/repo" }
    ]);
    const page = Number(url.searchParams.get("page"));
    const ids = page === 1 ? Array.from({ length: 100 }, (_, i) => i + 1) : [101, 102];
    return Response.json(ids.map(id => ({
      number: id, iid: id, title: `Issue ${id}`, html_url: `https://github.com/org/repo/issues/${id}`,
      web_url: `https://gitlab.com/org/repo/issues/${id}`, ...(provider === "github" && id % 4 === 0 && { pull_request: {} })
    })), page === 1 ? { headers: { "x-next-page": "2" } } : {});
  };
  const rows: string[] = [];
  for (let slice = 0; slice < 5; slice++) {
    const options = { token: "fixture", projectsRoot: root, fetchImpl, ...(position && { issuePosition: position }),
      maxIssuePages: 1, onIssueProgress: (next: IssuePosition | undefined) => { position = next; },
      onCoverage: (value: { complete: boolean }) => { coverage = value; } };
    const tasks = await (provider === "github" ? importGithubIssues(options) : importGitlabIssues(options));
    rows.push(...tasks.map(task => task.upstream!.id));
    if (coverage?.complete) break;
  }
  expect(coverage?.complete).toBe(true);
  expect(new Set(rows).size).toBe(provider === "github" ? 77 : 102);
  expect(rows).toContain("102");
  expect(rows.length).toBe(new Set(rows).size);
});

it.each(["github", "gitlab"] as const)("%s rejects changed ordering at a resumed boundary", async provider => {
  let position: IssuePosition | undefined;
  let previousKeys: string[] = [];
  let previousPage: import("../src/connectors/providers/resource-pages.ts").PageProgress | undefined;
  let changed = false;
  let report: { complete: boolean; reason: string; restart?: boolean } | undefined;
  const fetchImpl: typeof fetch = async target => {
    const url = new URL(String(target));
    if (!url.pathname.endsWith("/issues")) return Response.json([
      { id: 1, full_name: "org/repo", owner: { login: "org" }, name: "repo", path_with_namespace: "org/repo" }
    ]);
    const id = changed ? 2 : 1;
    return Response.json([{ number: id, iid: id, title: "Issue", html_url: "https://example.test/1", web_url: "https://example.test/1" }],
      { headers: { "x-next-page": "2" } });
  };
  const slice = () => (provider === "github" ? importGithubIssues : importGitlabIssues)({
    token: "fixture", projectsRoot: root, fetchImpl, maxIssuePages: 1,
    ...(position && { issuePosition: position }), previousKeys, ...(previousPage && { previousPage }),
    onIssueProgress: value => { position = value; }, onResourceKeys: value => { previousKeys = value; },
    onPageProgress: value => { previousPage = value; }, onCoverage: value => { report = value; }
  });
  expect(await slice()).toHaveLength(1);
  changed = true;
  expect(await slice()).toEqual([]);
  expect(report).toMatchObject({ complete: false, reason: "repeated", restart: true });
  expect(position).toBeUndefined();
});

it("retains the issue position on timeout and retries the same page", async () => {
  let position: IssuePosition | undefined;
  let timeout = true;
  let report: { complete: boolean; reason: string } | undefined;
  const requested: number[] = [];
  const fetchImpl: typeof fetch = async target => {
    const url = new URL(String(target));
    if (!url.pathname.endsWith("/issues")) return Response.json([
      { id: 1, full_name: "org/repo", owner: { login: "org" }, name: "repo", path_with_namespace: "org/repo" }
    ]);
    const page = Number(url.searchParams.get("page"));
    requested.push(page);
    if (page === 2 && timeout) throw new DOMException("deadline", "TimeoutError");
    return Response.json([{ number: page, title: "Issue", html_url: `https://example.test/${page}` }],
      page === 1 ? { headers: { "x-next-page": "2" } } : {});
  };
  const slice = () => importGithubIssues({
    token: "fixture", projectsRoot: root, fetchImpl, ...(position && { issuePosition: position }),
    onIssueProgress: value => { position = value; }, onCoverage: value => { report = value; }
  });
  expect((await slice()).map(row => row.upstream?.id)).toEqual(["1"]);
  expect(report).toMatchObject({ complete: false, reason: "timeout" });
  timeout = false;
  expect((await slice()).map(row => row.upstream?.id)).toEqual(["2"]);
  expect(report).toMatchObject({ complete: true });
  expect(requested).toEqual([1, 2, 2, 1]);
});

it("detects an issue removed between pages in the same slice", async () => {
  let first = true;
  let report: { complete: boolean; reason: string } | undefined;
  const fetchImpl: typeof fetch = async target => {
    const url = new URL(String(target));
    if (!url.pathname.endsWith("/issues")) return Response.json([
      { id: 1, full_name: "org/repo", owner: { login: "org" }, name: "repo" }
    ]);
    const page = Number(url.searchParams.get("page"));
    const start = page === 1 ? first ? 1 : 2 : 102;
    const end = page === 1 ? first ? 100 : 101 : 150;
    const response = Response.json(Array.from({ length: end - start + 1 }, (_, i) => ({
      number: start + i, title: "Issue", html_url: `https://example.test/${start + i}`
    })), page === 1 ? { headers: { "x-next-page": "2" } } : {});
    if (page === 2) first = false;
    return response;
  };
  const rows = await importGithubIssues({ token: "fixture", projectsRoot: root, fetchImpl,
    onCoverage: value => { report = value; } });
  expect(report?.complete).toBe(false);
  expect(rows).toEqual([]);
});

it("detects a repository removed across resource pages", async () => {
  let changed = false;
  let position: import("../src/connectors/providers/resource-pages.ts").ResourceBoundary | undefined;
  let previousKeys: string[] = [];
  let previousPage: import("../src/connectors/providers/resource-pages.ts").PageProgress | undefined;
  let report: { complete: boolean; reason: string } | undefined;
  const fetchImpl: typeof fetch = async target => {
    const url = new URL(String(target));
    const page = Number(url.searchParams.get("page"));
    const start = page === 1 ? changed ? 2 : 1 : changed ? 102 : 101;
    const end = page === 1 ? changed ? 101 : 100 : 150;
    return Response.json(Array.from({ length: end - start + 1 }, (_, i) => ({
      id: start + i, full_name: `org/repo${start + i}`, owner: { login: "org" }, name: `repo${start + i}`
    })), page === 1 ? { headers: { "x-next-page": "2" } } : {});
  };
  const options = { token: "fixture", projectsRoot: root, fetchImpl, scope: { repo: "absent" },
    onCoverage: (value: { complete: boolean; reason: string }) => { report = value; },
    onResourceKeys: (value: string[]) => { previousKeys = value; },
    onPageProgress: (value: import("../src/connectors/providers/resource-pages.ts").PageProgress) => { previousPage = value; },
    onResourceBoundary: (value: import("../src/connectors/providers/resource-pages.ts").ResourceBoundary | undefined) => { position = value; }
  };
  await importGithubIssues(options);
  changed = true;
  await importGithubIssues({ ...options, startPage: 2, previousKeys,
    ...(previousPage && { previousPage }), ...(position && { resourceBoundary: position }) });
  expect(report).toMatchObject({ complete: false, reason: "repeated" });
});

it("does not accept an empty explicitly promised continuation page", async () => {
  const { listResourcePages } = await import("../src/connectors/providers/resource-pages.ts");
  let progress: import("../src/connectors/providers/resource-pages.ts").PageProgress | undefined;
  let coverage: import("../src/connectors/providers/resource-pages.ts").ResourceCoverage | undefined;
  let empty = true;
  const request = async (page: number) => page === 1
    ? Response.json([{ id: 1 }], { headers: { "x-next-page": "2" } })
    : Response.json(empty ? [] : [{ id: 2 }]);
  const options = { onPageProgress: (value: import("../src/connectors/providers/resource-pages.ts").PageProgress) => { progress = value; },
    onCoverage: (value: import("../src/connectors/providers/resource-pages.ts").ResourceCoverage) => { coverage = value; }, maxPages: 1 };
  await listResourcePages(options, request, (row: { id: number }) => [String(row.id)]);
  const resume = () => listResourcePages({ ...options, startPage: 2, ...(progress && { previousPage: progress }) },
    request, (row: { id: number }) => [String(row.id)]);
  expect(await resume()).toEqual([]);
  expect(coverage).toMatchObject({ complete: false, nextPage: 2, reason: "failure" });
  empty = false;
  expect(await resume()).toEqual([{ id: 2 }]);
  expect(coverage?.complete).toBe(true);
});
