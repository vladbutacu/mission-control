import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { expect, it, onTestFinished } from "vitest";
import { createStateBackup } from "../src/core/backup/archive.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { dashboardAccess } from "../src/server/dashboard-access.ts";
import { startListening } from "../src/server/listen.ts";
import { attachTerminalWebSocketServer } from "../src/terminal/ws-server.ts";
import { createSessionManager } from "../src/terminal/session-manager.ts";
import WebSocket from "ws";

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
    const token = (await readFile(tokenPath, "utf8")).trim();
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(file.includes(token)).toBe(false);
    return { server, access, api, origin, code, login, token };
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
  expect(results.map(r => r.status).sort()).toEqual([303, 403]);
  const success = results.find(r => r.status === 303)!;
  expect(success.headers["location"]).toBe("/");
  const cookie = success.get("Set-Cookie")![0]!;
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
  const { api, login, origin, token } = await (await fixture()).start();
  for (const url of ["/api/state", "/API/state", "/api/events", "/api/assistant/settings"]) {
    await api.get(url).expect(401).expect("WWW-Authenticate", "Bearer");
  }
  await api.post("/api/shutdown").expect(401);
  await api.post("/api/assistant/access").set("Origin", origin).expect(401);
  await api.get("/api/state/shell").auth("wrong", { type: "bearer" }).expect(401);
  await api.get("/api/state/shell").auth(token, { type: "bearer" }).set("Host", "localhost").expect(403);
  const cookie = (await login().expect(303)).get("Set-Cookie")![0]!.split(";")[0]!;
  await api.get("/api/state").set("Cookie", cookie).set("Authorization", "Bearer invalid").expect(401);
  await api.get("/api/state").set("Cookie", cookie).set("Sec-Fetch-Site", "same-site").expect(403);
  await api.get("/api/state").set("Cookie", cookie).set("Origin", "http://127.0.0.1:1").expect(403);
  await api.post("/api/shutdown").set("Cookie", cookie).send({}).expect(403);
  await api.post("/api/shutdown").set("Cookie", cookie).set("Origin", origin).send({}).expect(400);
  const stream = await fetch(origin + "/api/events", { headers: { Cookie: cookie } });
  await stream.body?.cancel();
  expect(stream.status).toBe(200);
});

it("checks terminal credentials and browser origin before looking up a session", async () => {
  const { server, access, origin, login, token } = await (await fixture()).start();
  attachTerminalWebSocketServer(server, { manager: createSessionManager({ spawn: () => { throw Error("Unexpected terminal"); } }), authorize: access.authorizeUpgrade });
  const cookie = (await login()).get("Set-Cookie")![0]!.split(";")[0]!;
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

it("limits failed sign-ins and API requests without locking out active browsers or scripts", async () => {
  const { api, login, token } = await (await fixture()).start();
  const cookie = (await login().expect(303)).get("Set-Cookie")![0]!.split(";")[0]!;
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
  const { api, login } = await start();
  const first = (await login().expect(303)).get("Set-Cookie")![0]!.split(";")[0]!;
  const next = (await readFile(launch, "utf8")).match(/name="code" value="([\w-]{43})"/)?.[1];
  const second = (await login(next).expect(303)).get("Set-Cookie")![0]!.split(";")[0]!;
  expect(first === second).toBe(false);
  for (const cookie of [first, second]) await api.get("/api/state/shell").set("Cookie", cookie).expect(200);
});

it("accepts only fixed menu destinations when consuming a private launch", async () => {
  const { start } = await fixture();
  for (const [destination, expected] of [["capture", "/#/assistant?capture=1"], ["sam", "/#/assistant?menu=1"], ["https://example.org", "/"]]) {
    const { api, code } = await start();
    const response = await api.post("/auth/session").set("Origin", "null").type("form").send({ code, destination });
    expect(response.headers["location"]).toBe(expected);
  }
});
