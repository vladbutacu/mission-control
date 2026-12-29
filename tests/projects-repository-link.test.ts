import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { withFileLock } from "../src/core/infra/fs.ts";
import * as tasks from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";

describe("project repository links", () => {
  let root: string;
  const vault = new MemoryConnectorVault();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-project-repository-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function checkout(folder: string, origin?: string): string {
    const repoPath = path.join(root, folder);
    execFileSync("git", ["init", "-q", repoPath]);
    if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: repoPath });
    return repoPath;
  }

  it("reads and saves DCO sign-off for the registered checkout only", async () => {
    const api = request(createServer({ root, testMode: true }));
    const repoPath = checkout("app");
    const other = checkout("other");
    const { body: project } = await api.post("/api/projects").send({ repoPath }).expect(200);
    const url = `/api/projects/${project.id}`;
    await api.get(url + "/git-options").expect(200, { dcoSignoff: false });
    await api.patch(url).send({ dcoSignoff: "true" }).expect(400);
    await api.patch(url).send({ repoPath: other, dcoSignoff: true }).expect(400);
    await api.patch(url).send({ dcoSignoff: true }).expect(200);
    expect(execFileSync("git", ["config", "--local", "--get", "missioncontrol.signoff"],
      { cwd: repoPath, encoding: "utf8" }).trim()).toBe("true");
    await api.get(url + "/git-options").expect(200, { dcoSignoff: true });
    execFileSync("git", ["config", "--local", "missioncontrol.signoff", "false"], { cwd: repoPath });
    await api.get(url + "/git-options").expect(200, { dcoSignoff: false });
    await api.patch(url).send({ dcoSignoff: true }).expect(200);
    await api.patch(url).send({ dcoSignoff: false }).expect(200);
    await api.get(url + "/git-options").expect(200, { dcoSignoff: false });
  });

  it("normalizes links, clears them, and keeps the project ID on rename", async () => {
    const api = request(createServer({ root, testMode: true }));
    const { body: created } = await api.post("/api/projects").send({
      repoPath: checkout("app"), repositoryUrl: " https://GitLab.com/team/subgroup/app.git/ "
    }).expect(200);
    expect(created).toMatchObject({ name: "app", repositoryUrl: "https://gitlab.com/team/subgroup/app" });

    const { body: renamed } = await api.patch(`/api/projects/${created.id}`).send({
      name: "  Renamed app  ", repositoryUrl: ""
    }).expect(200);
    expect(renamed).toMatchObject({ id: created.id, name: "Renamed app", repoPath: created.repoPath });
    expect(renamed).not.toHaveProperty("repositoryUrl");
    const { body: projects } = await api.get("/api/projects").expect(200);
    expect(projects).toEqual([renamed]);
  });

  it("rejects invalid URLs and concurrent duplicate claims", async () => {
    const api = request(createServer({ root, testMode: true }));
    const first = checkout("first");
    for (const repositoryUrl of [
      "https://example.com/team/app", "https://github.com/team/app/issues",
      "https://gitlab.com/team/app/-/issues", "https://secret@github.com/team/app"
    ]) {
      await api.post("/api/projects").send({ repoPath: first, repositoryUrl }).expect(400);
    }

    const claims = await Promise.all([
      api.post("/api/projects").send({ repoPath: first, repositoryUrl: "https://github.com/Team/App" }),
      api.post("/api/projects").send({ repoPath: checkout("second"), repositoryUrl: "https://github.com/team/app.git" })
    ]);
    expect(claims.map(({ status }) => status).sort()).toEqual([200, 400]);
    const accepted = claims.find(({ status }) => status === 200)!;
    const rejected = claims.find(({ status }) => status === 400)!;
    expect(rejected.body.error).toContain(accepted.body.name);
    const { body: projects } = await api.get("/api/projects").expect(200);
    expect(projects).toEqual([accepted.body]);
  });

  it("binds a GitHub issue by the origin of a registered checkout", async () => {
    const api = request(createServer({ root, testMode: true, vault }));
    const repoPath = checkout("different-folder", "git@github.com:Team/App.git");
    const { body: project } = await api.post("/api/projects").send({ repoPath }).expect(200);
    const connection = await saveConnection(root, {
      id: "github-project-link", providerId: "github", status: "connected", authMethod: "token",
      accountLabel: "team", connectedAt: new Date().toISOString(), config: {}
    });
    await vault.set(connection.id, { accessToken: "fixture-token" });
    const issue = { number: 7, title: "Handle a ticket", state: "open", html_url: "https://github.com/team/app/issues/7" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      switch (new URL(String(url)).pathname) {
        case "/user/repos": return Response.json([{ full_name: "team/app", owner: { login: "team" }, name: "app" }]);
        case "/repos/team/app/issues": return Response.json([issue]);
        case "/repos/team/app/issues/7/dependencies/blocked_by":
        case "/repos/team/app/issues/7/dependencies/blocking": return Response.json([]);
        case "/repos/team/app/issues/7": return Response.json(issue);
        default: throw new Error(`Unexpected request: ${String(url)}`);
      }
    });

    const base = `/api/connectors/${connection.id}`;
    const { body: issues } = await api.post(`${base}/import`).expect(200);
    expect(await tasks.listTasks(root)).toEqual([]);
    const { body: task } = await api.post(`${base}/issues/start`).send({ key: issues[0].key }).expect(200);
    expect(task).toMatchObject({ projectId: project.id, repoPath: project.repoPath, targets: [{ path: project.repoPath }] });
  });

  it("resolves GitLab subgroup links at pickup and requires a single active match", async () => {
    const api = request(createServer({ root, testMode: true, vault }));
    const repositoryUrl = "https://gitlab.com/team/subgroup/app";
    for (const folder of ["clone-a", "clone-b"]) {
      await api.post("/api/projects").send({ repoPath: checkout(folder, `${repositoryUrl}.git`) }).expect(200);
    }
    const { body: project } = await api.post("/api/projects").send({ repoPath: checkout("chosen") }).expect(200);
    const connection = await saveConnection(root, {
      id: "gitlab-project-link", providerId: "gitlab", status: "connected", authMethod: "token",
      accountLabel: "team", connectedAt: new Date().toISOString(), config: {}
    });
    await vault.set(connection.id, { accessToken: "fixture-token" });
    const issue = { project_id: 73, iid: 18, title: "Handle a ticket", state: "opened", web_url: `${repositoryUrl}/-/issues/18` };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      switch (new URL(String(url)).pathname) {
        case "/api/v4/projects": return Response.json([{ id: 73, path_with_namespace: "team/subgroup/app" }]);
        case "/api/v4/projects/73/issues": return Response.json([issue]);
        case "/api/v4/projects/73/issues/18/links": return Response.json([]);
        case "/api/v4/projects/73/issues/18": return Response.json({ ...issue, description: "Source details" });
        default: throw new Error(`Unexpected request: ${String(url)}`);
      }
    });

    const base = `/api/connectors/${connection.id}`;
    const { body: issues } = await api.post(`${base}/import`).expect(200);
    const start = () => api.post(`${base}/issues/start`).send({ key: issues[0].key });
    const ambiguous = await start().expect(400);
    expect(ambiguous.body.error).toMatch(/multiple local projects/i);
    await api.patch(`/api/projects/${project.id}`).send({ repositoryUrl, status: "paused" }).expect(200);
    const paused = await start().expect(400);
    expect(paused.body.error).toMatch(/paused/i);
    expect(await tasks.listTasks(root)).toEqual([]);

    const { body: repointed } = await api.patch(`/api/projects/${project.id}`).send({
      status: "active", repoPath: checkout("new-path")
    }).expect(200);
    const createTask = tasks.createTask;
    const create = vi.spyOn(tasks, "createTask").mockImplementationOnce(async (harnessRoot, input) => {
      // Repointing must wait until the task exists so it can update the task's checkout.
      await expect(withFileLock(root, "data/state/projects.json", () => undefined, {
        maxAttempts: 1, retryDelayMs: 0
      })).rejects.toThrow("Timed out acquiring lock");
      return createTask(harnessRoot, input);
    });
    const { body: task } = await start().expect(200);
    expect(create).toHaveBeenCalledOnce();
    expect(task).toMatchObject({ projectId: project.id, repoPath: repointed.repoPath, targets: [{ path: repointed.repoPath }] });
    expect(task.description).toContain(repointed.repoPath);
    expect(task.description).toContain("Source details");
    await api.patch(`/api/projects/${project.id}`).send({ repositoryUrl: "" }).expect(200);
    expect((await start().expect(200)).body.id).toBe(task.id);
  });
});
