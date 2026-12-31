/* global console, process */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// This test uses the real launchd domain and fixed application identifiers.
if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || !process.env.RUNNER_TEMP) {
  throw Error("Run only on a disposable GitHub macOS runner.");
}
const home = process.env.HOME;
if (!home || !process.getuid) throw Error("Runner home or user ID unavailable.");
const label = "io.github.vladbutacu.mission-control";
const preferencesDomain = `${label}.menu`;
const domain = `gui/${process.getuid()}`;
const app = path.join(home, "Applications", "Mission Control.app");
const agents = path.join(home, "Library", "LaunchAgents");
const servicePlist = path.join(agents, `${label}.plist`);
const menuPlist = path.join(agents, `${label}.menu.plist`);
const launchctl = (...args) => execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const loaded = target => {
  try { launchctl("print", target); return true; } catch { return false; }
};
if ([app, servicePlist, menuPlist].some(existsSync) || loaded(`${domain}/${label}`) || loaded(`${domain}/${label}.menu`)) {
  throw Error("Runner already contains a Mission Control installation.");
}
try {
  execFileSync("/usr/bin/defaults", ["read", preferencesDomain], { stdio: "ignore" });
  throw Error("Runner already contains Mission Control menu preferences.");
} catch (error) {
  if (error.status !== 1) throw error;
}
const scratch = await mkdtemp(path.join(process.env.RUNNER_TEMP, "mc-native-"));
const root = path.join(scratch, "runtime");
const install = path.join(scratch, "installation");
const entry = path.join(install, "node_modules", "@vladbutacu", "mission-control", "bin", "mc.js");
const server = createServer();
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
const env = { ...process.env, HARNESS_ROOT: root, HARNESS_AUTONOMY: "0", PORT: String(port) };
const run = (file, args, options = {}) => execFileSync(file, args, { encoding: "utf8", timeout: 180_000, ...options });
const menuPid = () => {
  const match = launchctl("print", `${domain}/${label}.menu`).match(/^\s*pid\s*=\s*(\d+)\s*$/m);
  assert.ok(match, "The companion must have a running process");
  return Number(match[1]);
};
const displaySnapshot = path.join(scratch, "menu-display.json");
const hotkeyProbe = path.join(scratch, "hotkey-probe");
const waitForBinding = async (index, owned) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    let status = 0;
    try { run(hotkeyProbe, [String(index)]); } catch (error) {
      if (error.status !== 1) throw error;
      status = 1;
    }
    if ((status === 1) === owned) return;
    await sleep(200);
  }
  throw Error(`Shortcut ${index} was not ${owned ? "registered" : "released"}`);
};
const waitForMenuText = async (pid, expected) => {
  const deadline = Date.now() + 85_000;
  while (Date.now() < deadline) {
    assert.equal(menuPid(), pid, "The companion process must remain running during refresh");
    const snapshot = await readFile(displaySnapshot, "utf8").then(JSON.parse).catch(() => null);
    if (snapshot?.title === expected && snapshot?.tooltip === expected) return;
    await sleep(1000);
  }
  throw Error(`Companion did not display expected title and tooltip: ${expected}`);
};
const cli = (...args) => run(process.execPath, [entry, ...args], { env });
const waitForStatus = async expected => {
  const deadline = Date.now() + 30_000;
  let actual;
  while (Date.now() < deadline) {
    actual = cli("app", "menu-status").trim();
    if (actual === expected) return;
    await sleep(500);
  }
  throw Error(`Expected menu status ${expected}, received ${actual}`);
};
const seedPendingReview = () => writeFile(path.join(root, "data", "state", "tasks.json"), JSON.stringify([{
  id: "native-upgrade-review", title: "Synthetic review", agent: "test", links: [],
  resolution: "completed", artifactHandoff: { status: "pending" }
}]));
const preference = key => Number(run("/usr/bin/defaults", ["read", preferencesDomain, key]).trim());
const setPreference = (key, value) => run("/usr/bin/defaults", ["write", preferencesDomain, key, "-int", String(value)]);
const packageRoot = path.dirname(path.dirname(entry));
const installPackage = async archive => {
  await rm(packageRoot, { recursive: true, force: true });
  run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefix", install, archive]);
};
const buildIdentity = async () => createHash("sha256").update(await readFile(path.join(packageRoot, "dist", "server.js"))).digest("hex");
const serverInfo = async () => JSON.parse(await readFile(path.join(root, "data", "state", "server.json"), "utf8"));
const waitForServer = async oldPid => {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const info = await serverInfo().catch(() => null);
    if (info?.pid > 0 && info.pid !== oldPid && info.port === port) {
      try { process.kill(info.pid, 0); return info; } catch { /* Wait for the new service. */ }
    }
    await sleep(200);
  }
  throw Error("Replacement service did not start.");
};
let installed = false;
try {
  run("/usr/bin/swiftc", ["-module-cache-path", path.join(scratch, "swift-cache"), "tests/macos-hotkey-probe.swift", "-o", hotkeyProbe]);
  const displayProbe = path.join(scratch, "Contents/MacOS/menu-display-probe");
  await mkdir(path.dirname(displayProbe), { recursive: true });
  await mkdir(path.join(scratch, "Contents/Resources"), { recursive: true });
  await copyFile("bin/mission-control.icns", path.join(scratch, "Contents/Resources/mission-control.icns"));
  run("/usr/bin/swiftc", ["-D", "MENU_DISPLAY_TEST", "-module-cache-path", path.join(scratch, "swift-cache"), "bin/menu-shortcuts.swift", "bin/menu.swift", "-o", displayProbe]);
  run(displayProbe, []);
  await waitForBinding(2, false);
  await waitForBinding(3, false);
  const packed = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch]));
  await writeFile(path.join(scratch, "package.json"), '{"private":true}\n');
  const serviceConfig = async () => JSON.parse(await readFile(path.join(app, "Contents", "Resources", "service.json"), "utf8"));
  const expectedRecoveryConfig = { root, port, packageRoot, version: packed[0].version };
  const currentArchive = path.join(scratch, packed[0].filename);
  const fixtureDirectory = path.join(process.env.RUNNER_TEMP, "mission-control-upgrade");
  const fixtures = (await readdir(fixtureDirectory)).filter(name => name.endsWith(".tgz"));
  assert.equal(fixtures.length, 1, "Expected the pinned previous package");
  await installPackage(path.join(fixtureDirectory, fixtures[0]));
  const previousIdentity = await buildIdentity();
  console.log(`Current package version: ${packed[0].version}; previous build: ${previousIdentity}`);
  cli("app", "install");
  installed = true;
  assert.equal(run("/usr/bin/plutil", ["-extract", "RunAtLoad", "raw", servicePlist]).trim(), "true");
  const info = await serverInfo();
  assert.ok(info.pid > 0);
  assert.equal(info.port, port);
  assert.ok(loaded(`${domain}/${label}`));
  setPreference("shortcut", 2);
  cli("app", "menu");
  assert.equal(run("/usr/bin/plutil", ["-extract", "RunAtLoad", "raw", menuPlist]).trim(), "true");
  assert.ok(loaded(`${domain}/${label}.menu`));
  assert.ok(existsSync(path.join(app, "Contents", "MacOS", "mission-menu")));
  const menuBinary = path.join(app, "Contents", "MacOS", "mission-menu");
  const previousMenu = createHash("sha256").update(await readFile(menuBinary)).digest("hex");
  const marker = path.join(root, "upgrade-preservation.txt");
  await writeFile(marker, "synthetic runtime data");
  await seedPendingReview();
  assert.deepEqual(await serviceConfig(), { root, port });
  cli("app", "menu-off");
  cli("stop");
  await installPackage(currentArchive);
  const currentIdentity = await buildIdentity();
  assert.notEqual(currentIdentity, previousIdentity, "The installed server build must change");
  console.log(`Current build: ${currentIdentity}`);
  launchctl("kickstart", `${domain}/${label}`);
  const replacement = await waitForServer(info.pid);
  assert.notEqual(replacement.pid, info.pid);
  cli("app", "menu");
  assert.ok(loaded(`${domain}/${label}.menu`));
  assert.equal(preference("shortcut"), 2, "The Sam shortcut must survive the orderly upgrade");
  await waitForBinding(2, true);
  const currentMenu = createHash("sha256").update(await readFile(menuBinary)).digest("hex");
  assert.notEqual(currentMenu, previousMenu, "The compiled companion must change");
  assert.equal(await readFile(marker, "utf8"), "synthetic runtime data");
  assert.deepEqual(await serviceConfig(), expectedRecoveryConfig);
  console.log("Orderly upgrade replaced the server and companion and preserved runtime data.");
  await waitForStatus("pending");
  cli("stop");
  assert.equal(cli("app", "menu-status").trim(), "offline");
  cli("app", "menu-off");
  await waitForBinding(2, false);
  assert.ok(!loaded(`${domain}/${label}.menu`));
  assert.ok(!existsSync(menuPlist));
  assert.ok(!existsSync(path.join(app, "Contents", "MacOS", "mission-menu")));
  cli("app", "uninstall");
  installed = false;
  assert.ok(!existsSync(app) && !existsSync(servicePlist));
  assert.ok(existsSync(root));
  console.log("Packaged macOS install, menu, offline and removal checks passed.");

  // Replace the package without stopping the previous service first.
  await installPackage(path.join(fixtureDirectory, fixtures[0]));
  assert.equal(await buildIdentity(), previousIdentity);
  cli("app", "install");
  installed = true;
  const oldService = await serverInfo();
  await seedPendingReview();
  setPreference("shortcut", 2);
  setPreference("decisionsShortcut", 3);
  cli("app", "menu");
  const oldMenu = createHash("sha256").update(await readFile(menuBinary)).digest("hex");
  assert.deepEqual(await serviceConfig(), { root, port });
  await installPackage(currentArchive);
  assert.equal(await buildIdentity(), currentIdentity);
  process.kill(oldService.pid, 0);
  assert.equal((await serverInfo()).pid, oldService.pid);
  assert.equal(cli("app", "menu-status").trim(), "upgrade");
  assert.equal((await serverInfo()).pid, oldService.pid, "Polling must not restart the old service");
  cli("app", "menu-off");
  cli("app", "menu");
  const refreshedMenu = createHash("sha256").update(await readFile(menuBinary)).digest("hex");
  assert.notEqual(refreshedMenu, oldMenu, "Refreshing the companion must replace its executable");
  assert.equal((await serverInfo()).pid, oldService.pid, "Refreshing the companion must not restart the service");
  assert.equal(cli("app", "menu-status").trim(), "upgrade");
  // Use the same production display path with test-only observation enabled.
  await waitForBinding(2, true);
  await waitForBinding(3, true);
  launchctl("bootout", `${domain}/${label}.menu`);
  await waitForBinding(2, false);
  await waitForBinding(3, false);
  await rm(menuBinary);
  await copyFile(displayProbe, menuBinary);
  run("/usr/bin/plutil", ["-insert", "ProgramArguments.3", "-string", displaySnapshot, menuPlist]);
  launchctl("bootstrap", domain, menuPlist);
  const refreshedPid = Number(launchctl("kickstart", "-p", `${domain}/${label}.menu`));
  assert.ok(refreshedPid > 0);
  assert.equal(preference("shortcut"), 2, "The Sam shortcut must survive the interrupted upgrade");
  assert.equal(preference("decisionsShortcut"), 3, "The Needs you shortcut must survive the interrupted upgrade");
  await waitForBinding(2, true);
  await waitForBinding(3, true);
  await waitForMenuText(refreshedPid, "Needs you · Restart Mission Control");
  cli("stop");
  launchctl("kickstart", `${domain}/${label}`);
  const recovered = await waitForServer(oldService.pid);
  assert.notEqual(recovered.pid, oldService.pid);
  await waitForStatus("pending");
  await waitForMenuText(refreshedPid, "Needs you · Pending");
  const taskStore = path.join(root, "data", "state", "tasks.json");
  await writeFile(taskStore, "[]");
  await waitForStatus("clear");
  await waitForMenuText(refreshedPid, "Needs you · All clear");
  await writeFile(taskStore, "{}");
  await waitForStatus("stale");
  await waitForMenuText(refreshedPid, "Needs you · Stale");
  await writeFile(taskStore, "[]");
  await waitForStatus("clear");
  await waitForMenuText(refreshedPid, "Needs you · All clear");
  cli("stop");
  await waitForStatus("offline");
  await waitForMenuText(refreshedPid, "Needs you · Offline");
  launchctl("kickstart", `${domain}/${label}`);
  await waitForServer(recovered.pid);
  await waitForStatus("clear");
  await waitForMenuText(refreshedPid, "Needs you · All clear");
  console.log("The running companion displayed stale and offline status and recovered after each failure.");
  await waitForBinding(2, true);
  await waitForBinding(3, true);
  assert.equal(await readFile(marker, "utf8"), "synthetic runtime data");
  assert.deepEqual(await serviceConfig(), expectedRecoveryConfig);
  console.log("Interrupted upgrade preserved the old service until restart and recovered with the new package.");
  cli("app", "menu-off");
  await waitForBinding(2, false);
  await waitForBinding(3, false);
} finally {
  try {
    if (installed) cli("app", "uninstall");
  } finally {
    try { run("/usr/bin/defaults", ["delete", preferencesDomain]); } catch { /* The domain may not have been created. */ }
    await rm(scratch, { recursive: true, force: true });
  }
}
