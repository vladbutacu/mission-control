import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { listTasks, updateTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";
import { setGhExecImpl, resetGhExecImpl } from "../src/connectors/auth/gh-cli.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { dashboardAccess } from "../src/server/dashboard-access.ts";
import { getConnection, saveConnection } from "../src/connectors/store.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

describe("connectors API", () => {
  let root: string;
  const vault = new MemoryConnectorVault();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-connectors-api-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    resetGhExecImpl();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("lists providers with token-first capabilities", async () => {
    const app = createServer({ root, testMode: true, vault });
    const state = await request(app).get("/api/state").expect(200);
    expect(state.body.connectors.providers.map((provider: { id: string }) => provider.id)).toEqual([
      "github", "gitlab", "clickup", "gmail", "google-calendar"
    ]);
    expect(state.body.connectors.connections).toEqual([]);
  });

  it("connects with a personal token", async () => {
    const app = createServer({ root, testMode: true, vault });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).includes("api.github.com/user")) {
        return new Response(JSON.stringify({ id: 21, login: "octocat" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return originalFetch(input);
    };

    try {
      const connected = await request(app)
        .post("/api/connectors/github/connect")
        .send({ method: "token", token: "ghp_test_token" })
        .expect(200);
      expect(connected.body.providerId).toBe("github");
      expect(connected.body.authMethod).toBe("token");
      expect(connected.body.accountLabel).toBe("octocat");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("connects github via the local gh cli session", async () => {
    setGhExecImpl(async (_file, args) => {
      if (args[0] === "auth" && args[1] === "status") {
        return { stdout: "Logged in to github.com", stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "token") {
        return { stdout: "gh-cli-token\n", stderr: "" };
      }
      throw new Error(`unexpected gh call: ${args.join(" ")}`);
    });

    const app = createServer({ root, testMode: true, vault });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).includes("api.github.com/user")) {
        return new Response(JSON.stringify({ id: 21, login: "octocat" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return originalFetch(input);
    };

    try {
      const connected = await request(app)
        .post("/api/connectors/github/connect")
        .send({ method: "gh" })
        .expect(200);
      expect(connected.body.authMethod).toBe("gh_cli");
      expect(connected.body.accountLabel).toBe("octocat");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("previews only the CLI login and ID, rejects a switch before confirmation and syncs after refresh", async () => {
    const legacy = await saveConnection(root, {
      id: "old", providerId: "github", status: "connected", authMethod: "gh_cli", accountLabel: "Example",
      connectedAt: "fixture", config: { projectIds: ["p"], github: { owner: "example" } }
    });
    const access = dashboardAccess(root);
    await access.initialize(4827);
    const app = access.protect(createServer({ root, testMode: true, vault }));
    const auth = await readFile(path.join(root, "data/auth/token"), "utf8");
    const post = (url: string) => request(app).post(`/api/connectors/${url}`).set("Host", "127.0.0.1:4827");
    const authorized = (url: string) => post(url).auth(auth, { type: "bearer" });
    const preview = "old/gh-preview";
    const confirm = { method: "gh", connectionId: "old", verifySubject: "42" };
    const originalFetch = globalThis.fetch;
    let user = { id: 42, login: "example" };
    let signedIn = true;
    setGhExecImpl(async () => {
      if (!signedIn) throw Error("stderr secret-fixture");
      return { stdout: "secret-fixture", stderr: "" };
    });
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === "/user") return Response.json({ ...user, email: "private" });
      if (url.pathname === "/user/repos") return Response.json([{ full_name: "example/app", owner: { login: "example" }, name: "app" }]);
      if (url.pathname === "/repos/example/app/issues") return Response.json([
        { number: 5, title: "Open issue", html_url: "https://github.com/example/app/issues/5" }
      ]);
      throw Error("unexpected request");
    };
    try {
      await post(preview).expect(401);
      const before = await authorized("old/import").expect(400);
      expect(before.body.error).toMatch(/verify/i);
      const response = await authorized(preview).expect(200);
      expect(response.body).toEqual({ login: "example", subject: "42" });
      for (user of [{ id: 43, login: "example" }, { id: 42, login: "other" }]) {
        await authorized("github/connect").send(confirm).expect(400);
      }
      user = { id: 42, login: "user-secret-fixture" };
      const unsafe = await authorized(preview).expect(400);
      expect(unsafe.text).not.toContain("secret-fixture");
      signedIn = false;
      for (const result of [await authorized(preview).expect(400), await authorized("github/connect").send(confirm).expect(400)]) {
        expect(result.body.error).toContain("gh auth login");
        expect(result.text).not.toContain("secret-fixture");
      }
      expect(await getConnection(root, legacy.id)).toEqual(legacy);
      signedIn = true;
      user = { id: 42, login: "example" };
      await authorized("github/connect").send(confirm).expect(200);
      const refreshed = await authorized("github/connect").send({ method: "gh", connectionId: "old", refreshGeneration: 1 }).expect(200);
      expect(refreshed.body).toMatchObject({ id: "old", config: legacy.config, identity: { subject: "42", generation: 2 } });
      const issues = await authorized("old/import?coverage=1").expect(200);
      expect(issues.body).toMatchObject({ items: [{ title: expect.stringContaining("Open issue") }], coverage: { complete: true } });
      await authorized("github/connect").send({ method: "token", token: "fixture", connectionId: "old" }).expect(200);
      await authorized(preview).expect(400);
      await authorized("github/connect").send({ method: "gh", connectionId: "old", refreshGeneration: 2 }).expect(400);
      expect((await getConnection(root, legacy.id))?.authMethod).toBe("token");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("discovers issues without creating work and starts the chosen issue only once", async () => {
    const app = createServer({ root, testMode: true, vault });
    const connection = await saveConnection(root, {
      id: "conn-github",
      providerId: "github",
      status: "connected",
      authMethod: "token",
      accountLabel: "octocat",
      connectedAt: new Date().toISOString(),
      config: {}
    });
    await vault.set(connection.id, { accessToken: "github-token" });

    const { loadHarnessSettings, updateHarnessSettings } = await import("../src/core/settings.ts");
    const settings = await loadHarnessSettings(root);
    const projectsRoot = path.join(root, "projects");
    await updateHarnessSettings(root, { ...settings, projectsRoot });

    const repoDir = path.join(projectsRoot, "hello-world");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    await execFileAsync("mkdir", ["-p", projectsRoot]);
    await execFileAsync("git", ["init", repoDir]);
    await execFileAsync("git", ["remote", "add", "origin", "https://github.com/octocat/hello-world.git"], {
      cwd: repoDir
    });

    const { onboardProject } = await import("../src/core/projects/registry.ts");
    const project = await onboardProject(root, { repoPath: repoDir });
    const originalFetch = globalThis.fetch;
    let sourceState = "open";
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/user/repos")) {
        return new Response(
          JSON.stringify([{ full_name: "octocat/hello-world", owner: { login: "octocat" }, name: "hello-world" }]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/issues/1/dependencies/")) return Response.json([]);
      const issue = { number: 1, title: "First issue", state: sourceState, body: "Ticket acceptance criteria", html_url: "https://github.com/octocat/hello-world/issues/1" };
      if (new URL(url).pathname === "/repos/octocat/hello-world/issues/1") {
        return Response.json({ ...issue, title: "Current source title" });
      }
      if (new URL(url).pathname === "/repos/octocat/hello-world/issues") {
        const pulls = Array.from({ length: 10 }, (_, i) => ({
          number: i + 2, title: "Update dependency", pull_request: {}, html_url: `https://github.com/octocat/hello-world/pull/${i + 2}`
        }));
        if (new URL(url).searchParams.get("page") === "2") return Response.json([issue]);
        return Response.json(pulls, {
          headers: { Link: '<https://api.github.com/repos/octocat/hello-world/issues?page=2>; rel="next"' }
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    try {
      const base = `/api/connectors/${connection.id}`;
      const { body: candidates } = await request(app).post(`${base}/import`).expect(200);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({ title: expect.stringContaining("First issue"), url: "https://github.com/octocat/hello-world/issues/1" });
      expect((await request(app).get(`${base}/issues`).expect(200)).body).toEqual(candidates);
      expect((await request(app).post(`${base}/import`).expect(200)).body).toEqual(candidates);
      expect(await listTasks(root)).toHaveLength(0);
      const picks = await Promise.all([1, 2].map(() => request(app).post(`${base}/issues/start`).send({ key: candidates[0].key }).expect(200)));
      expect(picks[0]!.body.id).toBe(picks[1]!.body.id);
      const [task] = await listTasks(root);
      expect(task?.targets[0]?.path).toBe(project.repoPath);
      expect(task?.projectId).toBe(project.id);
      const linked = await request(app).get(`/api/projects/backlog/linked/${task!.id}`).expect(200);
      expect(linked.body).toMatchObject({ taskId: task!.id, readiness: "ready", number: "1" });
      expect(task?.title).toContain("Current source title");
      expect(task?.description).toContain("Ticket acceptance criteria");
      expect(task?.upstream).toMatchObject({ provider: "github", project: "octocat/hello-world", id: "1", url: candidates[0].url });
      await updateTask(root, task!.id, current => ({
        ...current, resolution: "completed", upstream: { ...current.upstream!, closedAt: new Date().toISOString() }
      }));
      expect((await request(app).get(`${base}/issues`).expect(200)).body).toEqual([]);
      sourceState = "closed";
      await request(app).post(`${base}/issues/start`).send({ key: candidates[0].key }).expect(400);
      expect(await listTasks(root)).toHaveLength(1);
      sourceState = "open";
      expect((await request(app).post(`${base}/import`).expect(200)).body).toEqual(candidates);
      expect((await request(app).get("/api/history").expect(200)).body.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "connector_imported", targetId: connection.id, summary: "Discovered 1 open ticket." })
      ]));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("serves cached ClickUp lists until explicitly refreshed", async () => {
    const app = createServer({ root, testMode: true, vault });
    const connection = await saveConnection(root, {
      id: "conn-clickup",
      providerId: "clickup",
      status: "connected",
      authMethod: "token",
      accountLabel: "Workspace",
      connectedAt: new Date().toISOString(),
      config: {
        clickup: {
          cachedResources: [{ id: "cached-list", label: "Cached / List", meta: { teamId: "team-1", listId: "cached-list" } }],
          resourcesSyncedAt: "2026-06-19T00:00:00.000Z"
        }
      }
    });
    await vault.set(connection.id, { accessToken: "clickup-token" });

    let remoteCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (URL.canParse(url) && new URL(url).hostname === "api.clickup.com") {
        remoteCalls += 1;
        if (url.endsWith("/team")) {
          return new Response(JSON.stringify({ teams: [{ id: "team-1", name: "Team" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.includes("/team/team-1/space")) {
          return new Response(JSON.stringify({ spaces: [{ id: "space-1", name: "Space" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.includes("/space/space-1/folder")) {
          return new Response(JSON.stringify({ folders: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.includes("/space/space-1/list")) {
          return new Response(JSON.stringify({ lists: [{ id: "fresh-list", name: "Fresh List" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
      }
      return originalFetch(input);
    };

    try {
      const cached = await request(app).get(`/api/connectors/${connection.id}/resources`).expect(200);
      expect(cached.body).toEqual([
        { id: "cached-list", label: "Cached / List", meta: { teamId: "team-1", listId: "cached-list" } }
      ]);
      expect(remoteCalls).toBe(0);

      const refreshed = await request(app).get(`/api/connectors/${connection.id}/resources?refresh=1`).expect(200);
      expect(refreshed.body[0]).toMatchObject({ id: "fresh-list", label: "Team / Space / Fresh List" });
      expect(remoteCalls).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
