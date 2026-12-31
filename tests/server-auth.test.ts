import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { expect, it, onTestFinished } from "vitest";
import { createStateBackup } from "../src/core/backup/archive.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { readWorkflowFiles } from "../src/core/workflows/cache.ts";
import { createServer } from "../src/server/app.ts";
import { dashboardAccess } from "../src/server/dashboard-access.ts";
import { pollMenuAttention } from "../src/server/menu-poll.ts";
import { startListening } from "../src/server/listen.ts";
import { attachTerminalWebSocketServer } from "../src/terminal/ws-server.ts";
import { createSessionManager } from "../src/terminal/session-manager.ts";
import WebSocket from "ws";
import { ui } from "../src/ui/app/state.ts";
import { attentionSections } from "../src/ui/features/home/selectors.ts";
import type { HarnessTask as UiTask, AppState, WorkflowSummary } from "../src/ui/app/types.ts";

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "dashboard-login-"));
  const root = join(base, "state");
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  await ensureHarnessRepository(root);
  const dir = join(root, "data/auth");
  const tokenPath = join(dir, "token");
  const launch = join(dir, "open.html");
  async function start(bindPort = 0) {
    const access = dashboardAccess(root);
    const server = await startListening(access.protect(createServer({ root, testMode: true })), bindPort, "127.0.0.1");
    onTestFinished(() => { server.close(); });
    const port = (server.address() as AddressInfo).port;
    await access.initialize(port);
    const origin = "http://127.0.0.1:" + port;
    const api = request(server);
    const file = await readFile(launch, "utf8");
    expect(file).toContain(origin + "/auth/session");
    const code = file.match(/name="code" value="([\w-]{43})"/)?.[1];
    expect(code).toBeTruthy();
    const login = (value = code, from = "null") => api.post("/auth/session").set("Origin", from).type("form").send({ code: value });
    async function session(value = code) {
      const response = await login(value).expect(200);
      const proof = response.text.match(/const proof = "([\w-]{43})"/)?.[1];
      expect(proof).toBeTruthy();
      const established = await api.post("/api/auth/launch").set("Origin", origin).type("form").send({ proof }).expect(204);
      return established.get("Set-Cookie")![0]!.split(";")[0]!;
    }
    const token = (await readFile(tokenPath, "utf8")).trim();
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(file.includes(token)).toBe(false);
    return { server, access, api, origin, code, login, session, token };
  }
  return { start, base, root, tokenPath, launch, dir };
}

it("keeps installation and launch credentials private and out of backups", async () => {
  const { start, root, base, tokenPath, launch, dir } = await fixture();
  await start();
  if (process.platform !== "win32") {
    for (const file of [dir, tokenPath, launch]) expect((await stat(file)).mode & 0o077).toBe(0);
    await chmod(tokenPath, 0o644);
    await expect(start()).rejects.toThrow(/private/i);
    await chmod(tokenPath, 0o600);
  }
  const manifest = await createStateBackup(root, join(base, "state.tar.gz"));
  expect(manifest.files.some(file => file.path.startsWith("data/auth/"))).toBe(false);
  await writeFile(tokenPath, "broken");
  await expect(start()).rejects.toThrow(/token/i);
});

it("consumes the launch code once and invalidates browser credentials on restart", async () => {
  const { start, launch } = await fixture();
  const first = await start();
  await first.login(first.code, "https://example.org").expect(403);
  const results = await Promise.all([first.login(), first.login()]);
  expect(results.map(r => r.status).sort()).toEqual([200, 403]);
  const success = results.find(r => r.status === 200)!;
  const proof = success.text.match(/const proof = "([\w-]{43})"/)?.[1];
  const established = await first.api.post("/api/auth/launch").set("Origin", first.origin).type("form").send({ proof }).expect(204);
  const cookie = established.get("Set-Cookie")![0]!;
  expect(cookie).toMatch(/Path=\/api; HttpOnly; SameSite=Strict/);
  const header = cookie.split(";")[0]!;
  await first.api.get("/api/state/shell").set("Cookie", header).expect(200);
  const next = (await readFile(launch, "utf8")).match(/name="code" value="([\w-]{43})"/)?.[1];
  expect(next).toBeTruthy();
  expect(next).not.toBe(first.code);
  await new Promise<void>(resolve => first.server.close(() => resolve()));
  const second = await start(Number(new URL(first.origin).port));
  await second.login(next).expect(403);
  await second.api.get("/api/state/shell").set("Cookie", header).expect(401);
  await second.api.get("/api/state/shell").auth(first.token, { type: "bearer" }).expect(200);
});

it("authenticates reads, writes, streams and Sam registration before routing", async () => {
  const { api, session, origin, token } = await (await fixture()).start();
  for (const url of ["/api/state", "/API/state", "/api/events", "/api/assistant/settings"]) {
    await api.get(url).expect(401).expect("WWW-Authenticate", "Bearer");
  }
  await api.post("/api/shutdown").expect(401);
  await api.post("/api/assistant/access").set("Origin", origin).expect(401);
  await api.get("/api/state/shell").auth("wrong", { type: "bearer" }).expect(401);
  await api.get("/api/state/shell").auth(token, { type: "bearer" }).set("Host", "localhost").expect(403);
  const cookie = await session();
  await api.get("/api/state").set("Cookie", cookie).set("Authorization", "Bearer invalid").expect(401);
  await api.get("/api/state").set("Cookie", cookie).set("Sec-Fetch-Site", "same-site").expect(403);
  await api.get("/api/state").set("Cookie", cookie).set("Origin", "http://127.0.0.1:1").expect(403);
  await api.post("/api/shutdown").set("Cookie", cookie).send({}).expect(403);
  await api.post("/api/shutdown").set("Cookie", cookie).set("Origin", origin).send({}).expect(400);
  const stream = await fetch(origin + "/api/events", { headers: { Cookie: cookie } });
  await stream.body?.cancel();
  expect(stream.status).toBe(200);
});

it("protects the read-only menu attention endpoint", async () => {
  const { api, token } = await (await fixture()).start();
  await api.get("/api/menu-attention").expect(401);
  const response = await api.get("/api/menu-attention").auth(token, { type: "bearer" }).expect(200);
  expect(response.body).toEqual({ status: "clear" });
  expect(response.headers["cache-control"]).toContain("no-store");
});

it("matches dashboard reply classification through the authenticated attention endpoint", async () => {
  const { root, start } = await fixture();
  const { api, token } = await start();
  const workflows = await readWorkflowFiles(root);
  const previous = ui.data;
  onTestFinished(() => { ui.data = previous; });
  const task = {
    id: "investigation", title: "Investigation", agent: "test", links: [],
    messages: [{ author: "agent", body: "Investigation response" }],
    workflowRun: { workflowId: "bugfix", currentStepId: "investigate", completedSteps: [], stepApprovals: {} }
  };
  for (const [workflowId, stepId, expectedSections, expectedStatus] of [
    ["bugfix", "investigate", [], "clear"],
    ["data-analysis", workflows.get("data-analysis")!.initial, ["awaiting"], "pending"]
  ] as const) {
    const workflow = workflows.get(workflowId)!;
    const current = { ...task, workflowRun: { ...task.workflowRun, workflowId, currentStepId: stepId } };
    ui.data = { workflows: [workflow as unknown as WorkflowSummary], inflightTaskIds: [] } as unknown as AppState;
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([current]));
    expect(attentionSections([current as unknown as UiTask]).map(section => section.id)).toEqual(expectedSections);
    const response = await api.get("/api/menu-attention").auth(token, { type: "bearer" }).expect(200);
    expect(response.body).toEqual({ status: expectedStatus });
  }
});

it("reports unknown workflow steps as incomplete through authenticated attention polling", async () => {
  const { root, start } = await fixture();
  const { api, token } = await start();
  const tasks = join(root, "data/state/tasks.json");
  const task = {
    id: "unknown", title: "Task", agent: "test", links: [],
    workflowRun: { workflowId: "code-feature-v3", currentStepId: "missing-step", completedSteps: [], stepApprovals: {} }
  };
  const status = async () => (await api.get("/api/menu-attention").auth(token, { type: "bearer" }).expect(200)).body.status;
  for (const step of ["missing-step", "constructor"]) {
    const unknown = { ...task, workflowRun: { ...task.workflowRun, currentStepId: step } };
    await writeFile(tasks, JSON.stringify([unknown]));
    expect(await status()).toBe("stale");
    await writeFile(tasks, JSON.stringify([unknown, { id: "blocked", title: "Blocked", agent: "test", links: [], blockedReason: "Blocked" }]));
    expect(await status()).toBe("pending-incomplete");
    await writeFile(tasks, JSON.stringify([{ ...unknown, forgeReview: { status: "ready" } }]));
    expect(await status()).toBe("pending-incomplete");
  }
  await writeFile(tasks, JSON.stringify([{ ...task, workflowRun: { ...task.workflowRun, currentStepId: "implement" } }]));
  expect(await status()).toBe("clear");
});

it("polls authenticated attention without changing the service or exposing credentials", async () => {
  const { root, start, tokenPath } = await fixture();
  const { origin } = await start();
  const port = Number(new URL(origin).port);
  const before = await readFile(tokenPath, "utf8");
  await expect(pollMenuAttention(root, port)).resolves.toBe("clear");
  expect(await readFile(tokenPath, "utf8")).toBe(before);
  await writeFile(tokenPath, "invalid");
  await expect(pollMenuAttention(root, port)).resolves.toBe("stale");
});

it("keeps pending work visible through authenticated polling when ledger coverage fails and recovers", async () => {
  const { root, start } = await fixture();
  const { api, origin, token } = await start();
  const port = Number(new URL(origin).port);
  const ledger = join(root, "data/autonomy-claims");
  await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
    { id: "p", agent: "test", links: [], title: "Private subject", resolution: "completed", artifactHandoff: { status: "pending" } }
  ]));
  await mkdir(ledger);
  const response = await api.get("/api/menu-attention").auth(token, { type: "bearer" }).expect(200);
  expect(response.body).toEqual({ status: "pending-incomplete" });
  expect(response.text).not.toContain("Private subject");
  await expect(pollMenuAttention(root, port)).resolves.toBe("pending-incomplete");
  expect(await stat(ledger)).toBeTruthy();
  await rm(ledger, { recursive: true });
  await expect(pollMenuAttention(root, port)).resolves.toBe("pending");
  await writeFile(join(root, "data/state/tasks.json"), "[]");
  await expect(pollMenuAttention(root, port)).resolves.toBe("clear");
  await expect(stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports an older service and recovers on a subsequent poll", async () => {
  const { root, start } = await fixture();
  await start();
  let upgraded = false;
  const server = createHttpServer((_req, res) => {
    if (!upgraded) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "pending" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.close(); });
  const port = (server.address() as AddressInfo).port;
  await expect(pollMenuAttention(root, port)).resolves.toBe("upgrade");
  upgraded = true;
  await expect(pollMenuAttention(root, port)).resolves.toBe("pending");
});

it("checks terminal credentials and browser origin before looking up a session", async () => {
  const { server, access, origin, session, token } = await (await fixture()).start();
  attachTerminalWebSocketServer(server, { manager: createSessionManager({ spawn: () => { throw Error("Unexpected terminal"); } }), authorize: access.authorizeUpgrade });
  const cookie = await session();
  function upgrade(headers: Record<string, string>) {
    return new Promise<number | undefined>((resolve, reject) => {
      const ws = new WebSocket(origin.replace("http", "ws") + "/api/terminal/ws?sessionId=missing", { headers });
      ws.once("unexpected-response", (_request, res) => { res.resume(); resolve(res.statusCode); });
      ws.once("error", reject);
    });
  }
  expect(await upgrade({ Origin: origin })).toBe(403);
  expect(await upgrade({ Cookie: cookie })).toBe(403);
  expect(await upgrade({ Cookie: cookie, Origin: "http://127.0.0.1:1" })).toBe(403);
  expect(await upgrade({ Cookie: cookie, Origin: origin })).toBe(404);
  expect(await upgrade({ Authorization: "Bearer " + token })).toBe(404);
});

it("rejects the default HTTP port because browsers omit it from the paired origin", async () => {
  const { root } = await fixture();
  await expect(dashboardAccess(root).initialize(80)).rejects.toThrow(/port 80/i);
});

it("limits updater proof and cutover requests independently", async () => {
  const { api, token } = await (await fixture()).start();
  const post = (route: string) => api.post(route).auth(token, { type: "bearer" }).send({ id: "inactive" });
  for (let i = 0; i < 30; i++) {
    await post("/auth/update-proof").expect(403);
    await post("/api/update/cutover").expect(409);
  }
  await post("/auth/update-proof").expect(429);
  await post("/api/update/cutover").expect(429);
  await api.get("/api/state/shell").auth(token, { type: "bearer" }).expect(200);
});

it("limits failed sign-ins and API requests without locking out active browsers or scripts", async () => {
  const { api, login, session, token } = await (await fixture()).start();
  const cookie = await session();
  for (let i = 0; i < 30; i++) {
    await login("invalid").expect(403);
    await api.get("/api/state/shell").auth("wrong", { type: "bearer" }).expect(401);
  }
  await login("invalid").expect(429);
  await api.get("/api/state/shell").auth("wrong", { type: "bearer" }).expect(429);
  await api.get("/api/state/shell").set("Cookie", cookie).expect(200);
  await api.get("/api/state/shell").auth(token, { type: "bearer" }).expect(200);
});

it("issues a separate opaque session per launch and keeps earlier browsers signed in", async () => {
  const { start, launch } = await fixture();
  const { api, session } = await start();
  const first = await session();
  const next = (await readFile(launch, "utf8")).match(/name="code" value="([\w-]{43})"/)?.[1];
  const second = await session(next);
  expect(first === second).toBe(false);
  for (const cookie of [first, second]) await api.get("/api/state/shell").set("Cookie", cookie).expect(200);
});

it("reuses a valid session only after a one-time private launch proof", async () => {
  const { start, launch } = await fixture();
  const { api, login, origin } = await start();
  const first = await login().expect(200);
  const proof = first.text.match(/const proof = "([\w-]{43})"/)?.[1];
  expect(proof).toBeTruthy();
  const establish = (value: string | undefined, cookie?: string) => {
    const req = api.post("/api/auth/launch").set("Origin", origin).type("form").send({ proof: value });
    return cookie ? req.set("Cookie", cookie) : req;
  };
  const created = await establish(proof).expect(204);
  const cookie = created.get("Set-Cookie")![0]!.split(";")[0]!;
  await establish(proof, cookie).expect(403);
  const next = (await readFile(launch, "utf8")).match(/name="code" value="([\w-]{43})"/)?.[1];
  const second = await login(next).expect(200);
  const nextProof = second.text.match(/const proof = "([\w-]{43})"/)?.[1];
  const reused = await establish(nextProof, cookie).expect(204);
  expect(reused.get("Set-Cookie")).toBeUndefined();
  await api.get("/api/state/shell").set("Cookie", cookie).expect(200);
  await establish(nextProof).expect(403);
});

it("replaces an invalid session and consumes a launch proof only once under concurrent requests", async () => {
  const { api, login, origin } = await (await fixture()).start();
  const response = await login().expect(200);
  const proof = response.text.match(/const proof = "([\w-]{43})"/)?.[1];
  expect(proof).toBeTruthy();
  const establish = () => api.post("/api/auth/launch")
    .set("Origin", origin)
    .set("Cookie", `mc_${new URL(origin).port}=invalid`)
    .type("form").send({ proof });
  const results = await Promise.all([establish(), establish()]);
  expect(results.map(result => result.status).sort()).toEqual([204, 403]);
  const cookie = results.find(result => result.status === 204)!.get("Set-Cookie")![0]!.split(";")[0]!;
  await api.get("/api/state/shell").set("Cookie", cookie).expect(200);
});

it("accepts only fixed menu destinations when consuming a private launch", async () => {
  const { start } = await fixture();
  for (const [destination, expected] of [["capture", "/#/assistant?capture=1"], ["sam", "/#/assistant?menu=1"], ["needs-you", "/#/home"], ["https://example.org", "/"]]) {
    const { api, code } = await start();
    const response = await api.post("/auth/session").set("Origin", "null").type("form").send({ code, destination });
    expect(response.status).toBe(200);
    expect(response.text).toContain(`location.replace(${JSON.stringify(expected)})`);
  }
});
