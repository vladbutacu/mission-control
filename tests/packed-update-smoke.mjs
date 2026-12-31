/* global process, setTimeout, URL, fetch, console */
// After npm run build and npm run build:server:
// node --experimental-strip-types --disable-warning=ExperimentalWarning tests/packed-update-smoke.mjs [--idle]
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, realpath, mkdir, writeFile, readFile, symlink, rm, cp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeAgentKitFixture } from "./helpers/agentkit-release.ts";

const repo = process.cwd();
const output = path.join(repo, ".scratch/update-progress");
const temp = await realpath(await mkdtemp(path.join(tmpdir(), "mc-packaged-update-")));
const root = path.join(temp, "runtime");
const prefix = path.join(temp, "prefix");
const name = "@vladbutacu/mission-control";
const installation = path.join(prefix, "lib/node_modules", name);
const current = JSON.parse(await readFile(path.join(repo, "package.json"), "utf8")).version;
const release = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
if (!release) throw Error("The packaged smoke requires a release version");
const target = [release[1], release[2], Number(release[3]) + 1].join(".");
const idle = process.argv.includes("--idle");
const children = [];
let browser, registry, logs = "";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const result = await fn(); if (result) return result; } catch { /* still starting */ }
    await wait(200);
  }
  throw Error("Timed out: " + fn.toString());
}
try {
  Object.assign(process.env, { HOME: temp, HARNESS_ROOT: root, HARNESS_PACKAGE_ROOT: repo,
    HARNESS_VAULT: "file", HARNESS_AGENTKIT_ROOT: path.join(temp, "agentkit") });
  await mkdir(output, { recursive: true });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", temp], { encoding: "utf8", maxBuffer: 20e6, env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false" } }));
  await mkdir(path.join(temp, "unpacked"));
  execFileSync("tar", ["-xzf", path.join(temp, packed[0].filename), "-C", path.join(temp, "unpacked")]);
  await mkdir(path.dirname(installation), { recursive: true });
  await cp(path.join(temp, "unpacked/package"), installation, { recursive: true });
  await symlink(path.join(repo, "node_modules"), path.join(installation, "node_modules"), "dir");
  await mkdir(path.join(prefix, "bin"));
  await symlink("../lib/node_modules/" + name + "/bin/mc.js", path.join(prefix, "bin/mission-control"));
  await ensureHarnessRepository(root);
  const { createTask } = await import("../src/core/tasks/create.ts");
  const { getTask } = await import("../src/core/tasks/store.ts");
  const task = await createTask(root, { title: "Packaged update fixture", description: "Preserve this work during preparation.", source: "manual" }, { skipCapture: true });
  if (idle) await writeFile(path.join(temp, "slow"), "skip slow build");
  const bin = path.join(temp, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "npm"), "#!/bin/sh\nexec " + process.execPath + " " + path.join(repo, "tests/helpers/packed-update-npm.mjs") + ' "$@" 2>>' + path.join(temp, "fixture-error") + '\n', { mode: 0o755 });
  registry = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ version: target }));
  });
  registry.listen(0, "127.0.0.1");
  await once(registry, "listening");
  const shell = path.join(temp, "shell");
  await writeFile(shell, '#!/bin/sh\nif [ "$1" = "-lc" ]; then shift; set -- -c "$@"; fi\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o700 });
  const env = { PATH: bin + path.delimiter + process.env.PATH, HOME: temp, SHELL: shell,
    HARNESS_ROOT: root, HARNESS_PACKAGE_ROOT: installation, HARNESS_VAULT: "file",
    HARNESS_AUTONOMY: "0", HARNESS_AGENTKIT_ROOT: path.join(temp, "agentkit"),
    PORT: "0", NODE_OPTIONS: "--require=" + path.join(repo, "tests/helpers/packed-update-preload.cjs"),
    MC_FIXTURE: temp, MC_INSTALLATION: installation, MC_TARGET: target, MC_MODULES: path.join(repo, "node_modules"),
    MC_REGISTRY: "http://127.0.0.1:" + registry.address().port };
  await writeAgentKitFixture(env.HARNESS_AGENTKIT_ROOT);
  const service = spawn(process.execPath, [path.join(installation, "dist/server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(service);
  service.stdout.on("data", chunk => logs += chunk);
  service.stderr.on("data", chunk => logs += chunk);
  const infoPath = path.join(root, "data/state/server.json");
  const info = await until(async () => JSON.parse(await readFile(infoPath, "utf8")));
  const base = "http://127.0.0.1:" + info.port;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto("file://" + path.join(root, "data/auth/open.html"));
  await page.waitForURL(base + "/**");
  await page.goto(base + "/#/settings?section=about");
  await page.getByRole("button", { name: "Check for updates" }).click();
  await page.getByRole("button", { name: "Update details" }).click();
  if (idle) {
    const navigations = [];
    const trackNavigation = frame => { if (frame === page.mainFrame()) navigations.push(frame.url()); };
    page.on("framenavigated", trackNavigation);
    await page.locator("#updateIdle").click();
    const record = path.join(root, ".mission-control/update-attempt.json");
    await until(async () => JSON.parse(await readFile(record, "utf8")).result === "ok", 90000);
    page.off("framenavigated", trackNavigation);
    if (navigations.length || new URL(page.url()).origin !== base) throw Error("Idle update navigated during preparation");
    const status = await until(async () => {
      const token = await readFile(path.join(root, "data/auth/token"), "utf8");
      const response = await fetch(base + "/api/version", { headers: { Authorization: "Bearer " + token } });
      const value = await response.json();
      return value.installed === target ? value : null;
    });
    if (status.attempt?.mode !== "idle" || (await getTask(root, task.id))?.description !== task.description) throw Error("Idle update lost work");
    await page.goto("file://" + path.join(root, "data/auth/open.html"));
    await page.waitForURL(base + "/**");
    await page.goto(base + "/#/settings?section=about");
    await page.getByText(target, { exact: false }).first().waitFor();
    const signedIn = await page.evaluate(async () => (await fetch("/api/version")).json());
    if (signedIn.installed !== target) throw Error("Idle replacement failed browser authentication");
    console.log("Packaged idle update passed.");
  } else {
  await page.locator("#updateNow").click();
  await until(() => stat(path.join(temp, "native-pid")));
  await page.reload();
  await page.getByRole("button", { name: /Update details|Updating Mission Control|Update failed/ }).first().click();
  await page.screenshot({ path: path.join(output, "packaged-progress.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(output, "packaged-mobile-dialog.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByText("The npm installation timed out.", { exact: false }).first().waitFor({ timeout: 30000 });
  await page.screenshot({ path: path.join(output, "packaged-timeout.png"), animations: "disabled" });
  await page.reload();
  await page.getByRole("button", { name: /Update failed|Update details/ }).first().click();
  await page.getByText("The npm installation timed out.", { exact: false }).first().waitFor();
  const retry = page.getByRole("button", { name: "Retry update" });
  await retry.waitFor();
  if (!(await retry.isEnabled())) throw Error("Retry was not restored after reload");
  const oldInfo = JSON.parse(await readFile(infoPath, "utf8"));
  if (oldInfo.pid !== info.pid || (await getTask(root, task.id))?.description !== task.description) throw Error("Timeout lost service or work");
  const oldStatus = await page.evaluate(async () => (await fetch("/api/version")).json());
  if (oldStatus.installed !== current || oldStatus.attempt?.diagnostic !== "install_deadline") throw Error("Incorrect timeout status");
  const pid = Number(await readFile(path.join(temp, "native-pid"), "utf8"));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  if (alive) {
    const state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    if (!state.startsWith("Z")) throw Error("Native child survived timeout");
  }
  await page.locator("#updateNow").click();
  await page.waitForURL(url => url.port !== String(info.port), { timeout: 60000 });
  await page.reload();
  await page.screenshot({ path: path.join(output, "packaged-handoff.png") });
  await page.waitForURL(base + "/#/settings?section=about", { timeout: 180000 });
  await page.getByText(target, { exact: false }).first().waitFor();
  await page.screenshot({ path: path.join(output, "packaged-returned.png") });
  const returned = await page.evaluate(async () => (await fetch("/api/version")).json());
  if (returned.installed !== target || (await getTask(root, task.id))?.description !== task.description) throw Error("Update lost work or authentication");
  console.log("Packaged browser timeout, child cleanup, retry and authenticated Settings return passed.");
  }
} catch (error) {
  console.error(error, logs);
  try { console.error("fixture error", await readFile(path.join(temp, "fixture-error"), "utf8")); } catch { /* no fixture error */ }
  throw error;
} finally {
  await browser?.close();
  // The updater may keep the handoff page alive after success.
  try {
    const attempt = JSON.parse(await readFile(path.join(root, ".mission-control/update-attempt.json"), "utf8"));
    const command = execFileSync("/bin/ps", ["-p", String(attempt.ownerPid), "-o", "command="], { encoding: "utf8" });
    if (command.includes("mc-apply-update-") && command.includes("apply-update.mjs")) process.kill(attempt.ownerPid, "SIGTERM");
  } catch { /* updater already exited */ }
  // The replacement is detached and must be stopped using its disposable registration.
  try {
    const info = JSON.parse(await readFile(path.join(root, "data/state/server.json"), "utf8"));
    if (Number.isSafeInteger(info.pid) && info.pid > 0) process.kill(info.pid, "SIGTERM");
  } catch { /* no running disposable service */ }
  for (const child of children) { try { child.kill("SIGTERM"); } catch { /* already stopped */ } }
  registry?.close();
  await wait(1000);
  await rm(temp, { recursive: true, force: true });
}
