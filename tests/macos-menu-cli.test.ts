import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

const execFileAsync = promisify(execFile);

it.skipIf(process.platform !== "darwin")("reports incomplete ledger coverage and recovery through the real menu-status CLI", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "menu-cli-"));
  const root = path.join(home, "state");
  await ensureHarnessRepository(root);
  const env = { ...process.env, HOME: home, HARNESS_ROOT: root, PORT: "0", HARNESS_AUTONOMY: "0", HARNESS_SAM_SIMULATION: "1" };
  const entry = path.resolve("src/server/index.ts");
  const server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", entry], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  server.stdout.on("data", chunk => { output += String(chunk); });
  server.stderr.on("data", chunk => { output += String(chunk); });
  onTestFinished(async () => {
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await new Promise<void>(resolve => server.once("exit", () => resolve()));
    }
    await rm(home, { recursive: true, force: true });
  });
  const infoPath = path.join(root, "data/state/server.json");
  let info: { port: number } | undefined;
  for (let attempt = 0; attempt < 100 && !info; attempt++) {
    if (server.exitCode !== null) throw new Error(`Service exited with ${server.exitCode}: ${output}`);
    try { info = JSON.parse(await readFile(infoPath, "utf8")) as { port: number }; }
    catch { await delay(100); }
  }
  if (!info) throw new Error("Service did not register within 10 seconds");
  const resources = path.join(home, "Applications/Mission Control.app/Contents/Resources");
  await mkdir(resources, { recursive: true });
  await writeFile(path.join(resources, "service.json"), JSON.stringify({ root, port: info.port }));
  const poll = async () => (await execFileAsync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", entry, "app", "menu-status"], { env })).stdout.trim();
  const ledger = path.join(root, "data/autonomy-claims");
  await writeFile(path.join(root, "data/state/tasks.json"), JSON.stringify([
    { id: "p", links: [], title: "Private subject", agent: "test", resolution: "completed", artifactHandoff: { status: "pending" } }
  ]));
  await mkdir(ledger);
  expect(await poll()).toBe("pending-incomplete");
  await rm(ledger, { recursive: true });
  expect(await poll()).toBe("pending");
  await writeFile(path.join(root, "data/state/tasks.json"), "[]");
  expect(await poll()).toBe("clear");
  await expect(stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);
