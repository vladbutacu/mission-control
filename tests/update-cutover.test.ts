import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeGlobalInstallation } from "./update-fixture.ts";
import { cutover } from "../scripts/update-cutover.mjs";
import { claimAttempt, readAttempt, transition } from "../scripts/update-record.mjs";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
describe("update cutover", () => {
  let dir: string, root: string, installation: string, candidate: string;
  let old: ChildProcess | undefined;
  let newPid: number | undefined;
  let port: number;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mc-cutover-")));
    root = path.join(dir, "root");
    installation = await makeGlobalInstallation(dir, "@example/mc");
    candidate = path.join(path.dirname(installation), ".mc-update-stage", "candidate");
    await mkdir(path.join(root, "data", "auth"), { recursive: true });
    await mkdir(path.join(root, "data", "state"), { recursive: true });
    await mkdir(path.join(candidate, "dist"), { recursive: true });
    await writeFile(path.join(candidate, "package.json"), JSON.stringify({ name: "@example/mc", version: "2.0.0" }));
    await writeFile(path.join(installation, "version"), "old");
    await writeFile(path.join(root, "data", "auth", "token"), "test-token");
    const oldScript = path.join(dir, "old.cjs");
    await writeFile(oldScript, `
const http = require("node:http"), fs = require("node:fs");
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer test-token") { res.writeHead(403).end(); return; }
  if (req.url === "/api/update/cutover" && fs.existsSync(__dirname + "/busy")) { res.writeHead(409).end(); return; }
  if (req.url === "/api/update/cutover") { res.writeHead(204).end(); setTimeout(() => process.exit(0), 30); }
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`);
    old = spawn(process.execPath, [oldScript], { stdio: ["ignore", "pipe", "ignore"] });
    port = await new Promise<number>(resolve => old!.stdout!.once("data", data => resolve(Number(String(data).trim()))));
    await writeFile(path.join(root, "data", "state", "server.json"), JSON.stringify({ pid: old.pid, port, host: "127.0.0.1" }));
    await writeFile(path.join(candidate, "dist", "server.js"), `
const fs = require("node:fs"), path = require("node:path"), http = require("node:http");
const root = process.env.HARNESS_ROOT, port = Number(process.env.PORT);
const a = JSON.parse(fs.readFileSync(path.join(root, ".mission-control/update-attempt.json")));
fs.writeFileSync(path.join(root, "child-pid"), String(process.pid));
http.createServer((req, res) => {
  if (req.url === "/auth/update-proof") res.end(JSON.stringify({url:"http://127.0.0.1:" + port + "/auth/update#proof"}));
}).listen(port, "127.0.0.1", () => {
  if (process.env.MC_TEST_NO_READY) return;
  fs.writeFileSync(path.join(root, "data/state/server.json"), JSON.stringify({pid:process.pid, port, host:"127.0.0.1"}));
  fs.writeFileSync(path.join(root, ".mission-control/update-ready.json"), JSON.stringify({id:a.id, version:"2.0.0", pid:process.pid, port}));
});
`);
  });
  afterEach(async () => {
    old?.kill();
    try { if (newPid) process.kill(newPid); } catch { /* already stopped */ }
    try { process.kill(Number(await readFile(path.join(root, "child-pid"), "utf8"))); } catch { /* no child */ }
    await rm(dir, { recursive: true, force: true });
    newPid = undefined;
  });
  function begin(mode: "now" | "idle", noReady = false) {
    const a = claimAttempt(root, "1.0.0", "2.0.0", mode, installation)!;
    transition(root, a.id, { stage: "prepared", candidate });
    const capability = "a".repeat(43);
    const work = cutover({
      root, id: a.id, original: installation, candidate, target: "2.0.0",
      env: { ...process.env, MC_UPDATE_MODE: mode, MC_UPDATE_CAPABILITY: capability, MC_UPDATE_PACKAGE: "@example/mc",
        ...(noReady ? { MC_TEST_NO_READY: "1" } : {}) },
      update: (patch: object) => transition(root, a.id, patch),
      log: () => {}, timing: { readyMs: 1200, failureMs: 1, successMs: 300, handoffMs: 1000, idleMs: 100 }
    });
    return { a, capability, work };
  }
  async function rememberNewPid() {
    try { newPid = JSON.parse(await readFile(path.join(root, "data/state/server.json"), "utf8")).pid; } catch { /* no server */ }
  }
  it("waits for the initiating tab, switches, verifies readiness and returns via sign-in", async () => {
    const { a, capability, work } = begin("now");
    for (let i = 0; i < 50 && !readAttempt(root)?.handoffPort; i++) await delay(20);
    const port = readAttempt(root)!.handoffPort!;
    expect(readAttempt(root)).toMatchObject({ stage: "handoff", result: null });
    expect(Date.parse(readAttempt(root)!.deadlineAt) - Date.now()).toBeLessThanOrEqual(1000);
    expect(old?.exitCode).toBeNull();
    const origin = "http://127.0.0.1:" + port;
    await fetch(origin + "/ack", { method: "POST", headers: { authorization: "Bearer " + capability, origin } });
    for (let i = 0; i < 100 && !readAttempt(root)?.result; i++) await delay(20);
    const status = await fetch(origin + "/status", { headers: { authorization: "Bearer " + capability } });
    expect(await status.json()).toMatchObject({ done: true, returnUrl: "http://127.0.0.1:" + Number(JSON.parse(await readFile(path.join(root, "data/state/server.json"), "utf8")).port) + "/auth/update#proof" });
    await work;
    await rememberNewPid();
    expect(readAttempt(root)).toMatchObject({ id: a.id, result: "ok" });
    expect(await readFile(path.join(installation, "dist/server.js"), "utf8")).toContain("createServer");
  });
  it("switches idle updates without a browser handoff", async () => {
    const { work } = begin("idle");
    await work;
    await rememberNewPid();
    expect(readAttempt(root)).toMatchObject({ result: "ok" });
    expect(readAttempt(root)?.handoffPort).toBeUndefined();
  });
  it("keeps serving when the initiating tab never acknowledges", async () => {
    const { work } = begin("now");
    await expect(work).rejects.toThrow("handoff_failed");
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "handoff_failed" });
    expect(old?.exitCode).toBeNull();
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("old");
  });
  it("defers idle cutover when work arrives", async () => {
    await writeFile(path.join(dir, "busy"), "");
    const { work } = begin("idle");
    await delay(250);
    expect(old?.exitCode).toBeNull();
    expect(readAttempt(root)?.result).toBeNull();
    await rm(path.join(dir, "busy"));
    await work;
    await rememberNewPid();
    expect(readAttempt(root)).toMatchObject({ result: "ok" });
  });
  it("keeps the previous binary retired when the new server fails readiness", async () => {
    const { work } = begin("idle", true);
    await expect(work).rejects.toThrow("startup_failed");
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "startup_failed" });
    expect(await readFile(installation + ".update-previous/version", "utf8")).toBe("old");
    // The test server deliberately does not publish its pid on failure.
  });
});
