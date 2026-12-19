import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { onboardProject } from "../src/core/projects/registry.ts";
import { getMergeRequestReviewSnapshot } from "../src/core/merge-request/reviews.ts";
import { createMergeRequestForRepo, markMergeRequestReadyForRepo } from "../src/core/merge-request/index.ts";
import { connectWithGhCli, connectWithToken, disconnectConnector, patchConnectorConfig } from "../src/connectors/connections.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { findMergeRequestByBranch, getMergeRequestState } from "../src/core/merge-request/status.ts";

vi.mock("../src/connectors/auth/gh-cli.ts", () => ({
  getGhToken: async () => "synthetic",
  isGhAuthenticated: async () => true
}));

describe("forge enrollment selection", () => {
  let root: string;
  let vault: MemoryConnectorVault;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "forge-enrollment-"));
    await ensureHarnessRepository(root);
    vault = new MemoryConnectorVault();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function project(name: string) {
    const repoPath = path.join(root, name);
    const exec = promisify(execFile);
    await exec("git", ["init", repoPath], { cwd: root });
    await exec("git", ["remote", "add", "origin", "https://github.com/example/" + name + ".git"], { cwd: repoPath });
    return onboardProject(root, { repoPath, name });
  }

  function enroll(id: number) {
    return connectWithToken(root, "github", "fixture-" + id, {
      vault, enroll: true,
      fetchImpl: async () => Response.json({ id, login: "same" })
    });
  }

  function statusOptions() {
    return {
      root, vault, repoPath: root, provider: "github" as const, number: 7,
      url: "https://github.com/example/app/pull/7",
      fetchImpl: vi.fn(async () => Response.json({ state: "open" }))
    };
  }

  it("uses the assigned account for nested GitLab project status and review", async () => {
    const slug = "org/team/product";
    const repoPath = path.join(root, "product");
    await promisify(execFile)("git", ["init", repoPath], { cwd: root });
    const nested = await onboardProject(root, { repoPath, repositoryUrl: "https://gitlab.com/" + slug });
    const accounts = [];
    for (const id of [1, 2]) {
      accounts.push(await connectWithToken(root, "gitlab", "fixture-" + id, {
        vault, enroll: true, fetchImpl: async () => Response.json({ id, username: "same" })
      }));
    }
    await patchConnectorConfig(root, accounts[1]!.id, { projectIds: [nested.id] });
    const url = "https://gitlab.com/" + slug + "/-/merge_requests/7?view=parallel";
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-2");
      if (String(input) === "https://gitlab.com/api/graphql") {
        expect(JSON.parse(String(init?.body)).variables.projectPath).toBe(slug);
        return Response.json({ data: { project: { mergeRequest: { changeRequesters: { nodes: [] } } } } });
      }
      expect(String(input)).toBe("https://gitlab.com/api/v4/projects/" + encodeURIComponent(slug) + "/merge_requests/7");
      return Response.json({ iid: 7, web_url: url, state: "opened", draft: false });
    });
    const options = { root, vault, repoPath, task: { projectId: nested.id }, provider: "gitlab" as const, number: 7, url, fetchImpl };
    expect(await getMergeRequestState(options)).toEqual({ state: "open" });
    expect(await getMergeRequestReviewSnapshot(options)).toMatchObject({ state: "open", number: 7, url });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("refuses a stale task enrollment even with one active account", async () => {
    await enroll(1);
    const options = statusOptions();
    const task = { upstream: { provider: options.provider, connectionId: "gone", id: "1", url: options.url } };
    expect(await getMergeRequestState({ ...options, task })).toMatchObject({ reason: "auth_missing" });
    expect(options.fetchImpl).not.toHaveBeenCalled();
  });

  it("uses a single legacy owner until project selection narrows the grant", async () => {
    const first = await enroll(1);
    expect(await getMergeRequestState(statusOptions())).toEqual({ state: "open" });
    const one = await project("one");
    await patchConnectorConfig(root, first.id, { projectIds: [one.id] });
    const options = statusOptions();
    expect(await getMergeRequestState({ ...options, task: { projectId: "two" } })).toMatchObject({ reason: "auth_missing" });
    expect(options.fetchImpl).not.toHaveBeenCalled();
  });

  it("resolves identical labels by project and rejects conflicting or removed owners", async () => {
    const first = await enroll(1);
    const second = await enroll(2);
    const one = await project("one");
    await patchConnectorConfig(root, first.id, { projectIds: [one.id] });
    const two = await project("two");
    await patchConnectorConfig(root, second.id, { projectIds: [two.id] });
    const options = statusOptions();
    const upstream = { provider: options.provider, connectionId: first.id, id: "1", url: options.url };
    const owners: number[] = [];
    const read = (projectId: string, source?: typeof upstream) => getMergeRequestState({
      ...options,
      url: "https://github.com/example/" + (projectId === one.id ? "one" : "two") + "/pull/7",
      task: { projectId, ...(source ? { upstream: source } : {}) },
      fetchImpl: async (_, init) => {
        const bearer = new Headers(init?.headers).get("Authorization");
        owners.push([1, 2].find(id => bearer === "Bearer fixture-" + id) ?? 0);
        return Response.json({ state: "open" });
      }
    });
    expect((await read(one.id, upstream)).state).toBe("open");
    expect((await read(two.id)).state).toBe("open");
    expect((await read(two.id, upstream)).state).toBeNull();
    expect((await read("other")).state).toBeNull();
    await disconnectConnector(root, first.id, { vault });
    expect((await read(one.id)).state).toBeNull();
    expect((await read(one.id, upstream)).state).toBeNull();
    expect((await read(two.id)).state).toBe("open");
    expect(owners).toEqual([1, 2, 2]);
  });

  it("keeps the upstream account for branch discovery, reviews and handoff", async () => {
    await enroll(1);
    const second = await enroll(2);
    const one = await project("one");
    const options = statusOptions();
    const url = "https://github.com/example/one/pull/7";
    const detail = { state: "open", html_url: url, number: 7, draft: true, node_id: "node", head: { sha: "rev" } };
    const calls: string[] = [];
    const access = {
      ...options, repoPath: one.repoPath, url,
      task: { projectId: one.id, upstream: { provider: options.provider, connectionId: second.id, id: "1", url } },
      fetchImpl: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (new Headers(init?.headers).get("Authorization") !== "Bearer fixture-2") throw new Error("Wrong owner");
        calls.push(init?.method ?? "GET");
        if (String(input).includes("/reviews?")) return Response.json([]);
        if (String(input).includes("/pulls?")) return Response.json([detail]);
        return Response.json(detail);
      }
    };
    expect(await findMergeRequestByBranch({ ...access, branch: "work" })).toMatchObject({ number: 7 });
    expect(await getMergeRequestReviewSnapshot(access)).toMatchObject({ draft: true, headRevision: "rev" });
    await markMergeRequestReadyForRepo({ ...access, expectedHeadRevision: "rev", expectedUrl: url });
    expect(calls).toEqual(["GET", "GET", "GET", "GET", "POST"]);
  });

  it("rechecks the grant after lookup before creating a draft", async () => {
    const first = await enroll(1);
    const one = await project("one");
    await patchConnectorConfig(root, first.id, { projectIds: [one.id] });
    const methods: string[] = [];
    await expect(createMergeRequestForRepo({
      root, vault, repoPath: one.repoPath, task: { projectId: one.id },
      sourceBranch: "work", targetBranch: "main", title: "Test", description: "",
      fetchImpl: async (_, init) => {
        methods.push(init?.method ?? "GET");
        await patchConnectorConfig(root, first.id, { projectIds: [] });
        return Response.json([]);
      }
    })).rejects.toThrow(/enrollment/i);
    expect(methods).toEqual(["GET"]);
  });

  it("refuses a CLI account change even with an unchanged label", async () => {
    await connectWithGhCli(root, { vault, fetchImpl: async () => Response.json({ id: 1, login: "same" }) });
    let requests = 0;
    const result = await getMergeRequestState({
      ...statusOptions(),
      fetchImpl: async url => {
        if (String(url).endsWith("/user")) return Response.json({ id: 2, login: "same" });
        requests++;
        return Response.json({ state: "open" });
      }
    });
    expect(result).toMatchObject({ reason: "auth_missing" });
    expect(requests).toBe(0);
  });
});
