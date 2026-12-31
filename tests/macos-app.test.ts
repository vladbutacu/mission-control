import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { switchJournal } from "../scripts/update-switch.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import * as sessions from "../src/runtime/sessions.ts";
import { serverInfoPath } from "../src/server/control.ts";
import { runMacApp } from "../src/server/macos-app.ts";

vi.mock("node:child_process", { spy: true });

describe.skipIf(process.platform === "win32")("Mission Control macOS app", () => {
  let home: string;
  let root: string;
  let packageRoot: string;
  let bundle: string;
  let registration: string;
  let installed: boolean;
  let menuLoaded: boolean;
  let port: number;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(tmpdir(), "mission-control-app-")));
    root = path.join(home, "Runtime & Data");
    packageRoot = path.join(home, "Installed Package");
    bundle = path.join(home, "Applications", "Mission Control.app");
    registration = path.join(home, "Library", "LaunchAgents", "io.github.vladbutacu.mission-control.plist");
    installed = false;
    menuLoaded = false;
    await ensureHarnessRepository(root);
    for (const dir of ["bin", "dist/ui"]) await mkdir(path.join(packageRoot, dir), { recursive: true });
    for (const name of ["mac-recovery.mjs", "update-prepare.mjs", "update-switch.mjs", "update-record.mjs"]) {
      await mkdir(path.join(packageRoot, "scripts"), { recursive: true });
      await copyFile(fileURLToPath(new URL("../scripts/" + name, import.meta.url)), path.join(packageRoot, "scripts", name));
    }
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ version: "2.0.0" }));
    await writeFile(path.join(packageRoot, "bin", "mission-control.icns"), "icon fixture");
    await writeFile(path.join(packageRoot, "dist", "server.js"), "");
    await writeFile(path.join(packageRoot, "dist", "ui", "index.html"), "");
    vi.stubEnv("HOME", home);
    vi.stubEnv("HARNESS_SAM_CONFIG", undefined);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP test port.");
    port = address.port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    vi.stubEnv("PORT", String(port));
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, callback: (error: null, stdout: string, stderr: string) => void) => {
      callback(null, "", "");
      return {};
    }) as typeof execFile);
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file === "/usr/bin/codesign") throw new Error("Unsigned");
      if (file !== "/bin/launchctl") return "";
      const [operation, target] = args as string[];
      if (args?.some(value => String(value).match(/mission-control\.menu(?:\.plist)?$/))) {
        if (operation === "print" && !menuLoaded) throw Object.assign(new Error("Missing"), { status: 113 });
        if (operation === "bootstrap") menuLoaded = true;
        if (operation === "bootout") menuLoaded = false;
        return "status";
      }
      if (operation === "print" && target?.includes(".mission-control") && !installed) throw Object.assign(new Error("Missing"), { status: 113 });
      if (operation === "bootstrap") installed = true;
      if (operation === "bootout") installed = false;
      if (operation === "kickstart") {
        writeFileSync(serverInfoPath(root), JSON.stringify({ host: "127.0.0.1", port, pid: process.pid }));
        return String(process.pid);
      }
      return "status";
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.mocked(execFileSync).mockRestore();
    vi.mocked(execFile).mockRestore();
    await rm(home, { recursive: true, force: true });
  });

  const run = (command: string) => runMacApp(command, { root, packageRoot });

  it("installs a native app icon and a login service using the packaged server", async () => {
    await run("install");
    expect(await readFile(path.join(bundle, "Contents", "Info.plist"), "utf8"))
      .toContain("<key>CFBundleIconFile</key><string>mission-control.icns</string>");
    expect(await readFile(path.join(bundle, "Contents", "Resources", "mission-control.icns"), "utf8"))
      .toBe("icon fixture");
    expect((await stat(path.join(bundle, "Contents", "MacOS", "mission-control"))).mode & 0o111).toBe(0o111);
    const plist = await readFile(registration, "utf8");
    expect(plist).not.toContain("HARNESS_SAM_CONFIG");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain(`<key>PORT</key><string>${port}</string>`);
    expect(plist).toContain("Runtime &amp; Data");
    expect(plist).toContain("Installed Package/dist/server.js");
    expect(installed).toBe(true);
  });

  it("installs a package-independent launcher and recovery helpers", async () => {
    await run("install");
    const resources = path.join(bundle, "Contents", "Resources");
    const launcher = await readFile(path.join(bundle, "Contents", "MacOS", "mission-control"), "utf8");
    expect(launcher).toContain(path.join(resources, "mac-recovery.mjs"));
    for (const name of ["mac-recovery.mjs", "update-prepare.mjs", "update-switch.mjs", "update-record.mjs"]) {
      expect(await readFile(path.join(resources, name), "utf8")).toBe(await readFile(path.join(packageRoot, "scripts", name), "utf8"));
    }
    expect(JSON.parse(await readFile(path.join(resources, "service.json"), "utf8")))
      .toMatchObject({ root, port, packageRoot });
  });

  it("executes the installed launcher across a missing-package rename gap", async () => {
    packageRoot = path.join(home, "prefix", "lib", "node_modules", "@vladbutacu", "mission-control");
    const source = fileURLToPath(new URL("../scripts/", import.meta.url));
    await mkdir(path.join(packageRoot, "scripts"), { recursive: true });
    await mkdir(path.join(packageRoot, "dist", "ui"), { recursive: true });
    await mkdir(path.join(packageRoot, "bin"));
    await mkdir(path.join(home, "prefix", "bin"), { recursive: true });
    await symlink("../lib/node_modules/@vladbutacu/mission-control/bin/mc.js", path.join(home, "prefix", "bin", "mission-control"));
    for (const name of ["mac-recovery.mjs", "update-prepare.mjs", "update-switch.mjs", "update-record.mjs"]) {
      await copyFile(path.join(source, name), path.join(packageRoot, "scripts", name));
    }
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ version: "2.0.0" }));
    await writeFile(path.join(packageRoot, "bin", "mission-control.icns"), "icon");
    const sentinel = path.join(home, "opened");
    await writeFile(path.join(packageRoot, "dist", "server.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, process.argv.slice(2).join(" "));`);
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ version: "2.0.0", type: "commonjs" }));
    await writeFile(path.join(packageRoot, "dist", "ui", "index.html"), "");
    await run("install");
    const retired = packageRoot + ".update-previous";
    await rename(packageRoot, retired);
    await mkdir(path.dirname(switchJournal(root)), { recursive: true });
    await writeFile(switchJournal(root), JSON.stringify({
      installation: packageRoot, retired, candidate: path.join(path.dirname(packageRoot), ".mc-update-fixture", "candidate"), phase: "moving"
    }));
    await promisify(execFile)(path.join(bundle, "Contents", "MacOS", "mission-control"), [], { timeout: 10000 });
    expect(await readFile(sentinel, "utf8")).toBe("app open");
  });

  it("upgrades only its own legacy launcher", async () => {
    await run("install");
    const executable = path.join(bundle, "Contents", "MacOS", "mission-control");
    const node = await (await import("node:fs/promises")).realpath(process.execPath);
    const candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];
    let executableNode = node;
    for (const candidate of candidates) {
      if (await (await import("node:fs/promises")).realpath(candidate).catch(() => null) === node) {
        executableNode = candidate;
        break;
      }
    }
    const legacy = `#!/bin/sh
if message=$('${executableNode}' '${path.join(packageRoot, "dist", "server.js")}' app open 2>&1); then exit 0; fi
exec /usr/bin/osascript -e 'on run argv' -e 'display alert "Mission Control" message (item 1 of argv)' -e 'end run' "$message"
`;
    await writeFile(executable, legacy);
    await run("open");
    expect(await readFile(executable, "utf8")).toContain("mac-recovery.mjs");
    await writeFile(executable, "#!/bin/sh\necho custom\n");
    await run("open");
    expect(await readFile(executable, "utf8")).toBe("#!/bin/sh\necho custom\n");
  });

  it("refreshes the owned recovery configuration after an upgrade", async () => {
    await run("install");
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ version: "3.0.0" }));
    await run("open");
    const config = JSON.parse(await readFile(path.join(bundle, "Contents", "Resources", "service.json"), "utf8"));
    expect(config.version).toBe("3.0.0");
  });

  it("opts into the menu separately and cleans its login item on uninstall", async () => {
    await run("install");
    const agent = registration.replace(".plist", ".menu.plist");
    const source = path.join(packageRoot, "bin", "menu.swift");
    await writeFile(source, "// fixture");
    await expect(stat(agent)).rejects.toMatchObject({ code: "ENOENT" });
    await run("menu");
    const xml = await readFile(agent, "utf8");
    expect(xml).toContain("<key>RunAtLoad</key><true/>");
    expect(xml).toContain("Mission Control.app/Contents/MacOS/mission-menu");
    expect(xml).not.toContain("token");
    await run("uninstall");
    await expect(stat(agent)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes menu removal with an in-progress companion build across harness roots", async () => {
    await run("install");
    await writeFile(path.join(packageRoot, "bin", "menu.swift"), "// fixture");
    let onStart!: () => void;
    let onFinish!: () => void;
    const started = new Promise<void>(resolve => { onStart = resolve; });
    const finish = new Promise<void>(resolve => { onFinish = resolve; });
    vi.mocked(execFile).mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: null) => void) => {
      onStart();
      void finish.then(() => callback(null));
      return {};
    }) as typeof execFile);
    const installing = run("menu");
    await started;
    const removing = runMacApp("menu-off", { root: home, packageRoot });
    try {
      await expect(Promise.race([removing, new Promise(resolve => setTimeout(() => resolve("waiting"), 80))])).resolves.toBe("waiting");
    } finally {
      onFinish();
      await Promise.all([installing, removing]);
    }
    expect(menuLoaded).toBe(false);
  });

  it("preserves the menu registration when launchctl inspection fails", async () => {
    await run("install");
    await writeFile(path.join(packageRoot, "bin", "menu.swift"), "// fixture");
    await run("menu");
    const agent = registration.replace(".plist", ".menu.plist");
    const implementation = vi.mocked(execFileSync).getMockImplementation()!;
    vi.mocked(execFileSync).mockImplementation((file, args, options) => {
      if (file === "/bin/launchctl" && args?.[0] === "print" && String(args[1]).endsWith(".menu")) {
        throw Object.assign(Error("launchctl timeout"), { code: "ETIMEDOUT" });
      }
      return implementation(file, args, options);
    });
    await expect(run("menu-off")).rejects.toThrow("launchctl timeout");
    expect(await stat(agent)).toBeTruthy();
    expect(menuLoaded).toBe(true);
  });

  it("removes the shortcut process independently and starts the service again on demand", async () => {
    await run("install");
    await writeFile(path.join(packageRoot, "bin", "menu.swift"), "// fixture");
    await run("menu");
    expect(menuLoaded).toBe(true);
    await run("menu-off");
    expect(menuLoaded).toBe(false);
    expect(installed).toBe(true);
    await run("menu");
    installed = false;
    await rm(serverInfoPath(root));
    await run("sam");
    expect(installed).toBe(true);
    await run("uninstall");
    expect(menuLoaded).toBe(false);
    expect(installed).toBe(false);
  });

  it("reports only a coarse attention state, never ticket content", async () => {
    const { menuAttention } = await import("../src/server/menu-status.ts");
    const legacy = path.join(root, "workflows/ticket.yml");
    await writeFile(legacy, "# untouched");
    expect(await menuAttention(root)).toBe("clear");
    expect(await readFile(legacy, "utf8")).toBe("# untouched");
    await writeFile(path.join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "p", agent: "test", links: [], title: "Private subject", resolution: "completed", artifactHandoff: { status: "pending" } }
    ]));
    expect(await menuAttention(root)).toBe("pending");
  });

  it("distinguishes a stalled agent from an actively progressing run", async () => {
    const { menuAttention } = await import("../src/server/menu-status.ts");
    const inflight = vi.spyOn(sessions, "listInflightTaskIds").mockReturnValue(["t"]);
    try {
      const now = new Date().toISOString();
      const task = { id: "t", agent: "test", links: [], title: "Test", runId: "r", startedAt: new Date(Date.now() - 6 * 3600000).toISOString(), lastProgressAt: now };
      const file = path.join(root, "data/state/tasks.json");
      await writeFile(file, JSON.stringify([task]));
      expect(await menuAttention(root)).toBe("clear");
      await writeFile(file, JSON.stringify([{ ...task, lastProgressAt: new Date(Date.now() - 600000).toISOString() }]));
      expect(await menuAttention(root)).toBe("pending");
    } finally {
      inflight.mockRestore();
    }
  });

  it("does not start a stopped service or open a browser to read menu status", async () => {
    await run("install");
    installed = false;
    await rm(serverInfoPath(root));
    vi.mocked(execFileSync).mockClear();
    await expect(run("menu-status")).resolves.toBe("offline");
    expect(installed).toBe(false);
    expect(vi.mocked(execFileSync).mock.calls.some(([file]) => file === "/usr/bin/open")).toBe(false);
  });

  it("routes menu actions through the registered private launch file", async () => {
    await run("install");
    await run("capture");
    await run("sam");
    await run("needs-you");
    const urls = vi.mocked(execFileSync).mock.calls.filter(c => c[0] === "/usr/bin/open").map(c => String(c[1]));
    expect(urls.map(url => new URL(url).hash)).toEqual(["#capture", "#sam", "#needs-you"]);
    expect(urls.every(url => url.startsWith("file:///") && !url.includes("?"))).toBe(true);
  });

  it("keeps the explicit Sam configuration path across desktop launches without copying credentials", async () => {
    const config = path.join(home, "Private & Local", "sam.json");
    await mkdir(path.dirname(config));
    await writeFile(config, JSON.stringify({ inference: { apiKeyFile: "private-key-file" } }));
    vi.stubEnv("HARNESS_SAM_CONFIG", path.relative(process.cwd(), config));
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, "Pi profiles"));
    vi.stubEnv("EXAMPLE_API_KEY", "synthetic-credential");
    await run("install");
    const plist = await readFile(registration, "utf8");
    expect(plist).toContain(`<key>HARNESS_SAM_CONFIG</key><string>${home}/Private &amp; Local/sam.json</string>`);
    expect(plist).toContain(`<key>PI_CODING_AGENT_DIR</key><string>${home}/Pi profiles</string>`);
    expect(plist).not.toMatch(/synthetic-credential|private-key-file|EXAMPLE_API_KEY/);
  });

  it("opens the registered root and port only after the managed process registers", async () => {
    await run("install");
    vi.stubEnv("PORT", String(port + 1));
    await runMacApp("open", { root: path.join(home, "Other"), packageRoot });
    expect(execFileSync).toHaveBeenCalledWith("/bin/launchctl", ["kickstart", "-p", expect.stringContaining(".mission-control")], expect.anything());
    expect(execFileSync).toHaveBeenCalledWith("/usr/bin/open", [path.join(root, "data/auth/open.html")], expect.anything());
  });

  it("makes the service log available after a failed installation", async () => {
    const log = path.join(home, "Library", "Logs", "Mission Control.log");
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, "startup failure");
    vi.mocked(execFileSync).mockReturnValueOnce("startup failure");
    await expect(run("logs")).resolves.toBe("startup failure");
    expect(execFileSync).toHaveBeenCalledWith("/usr/bin/tail", ["-n", "100", log], expect.anything());
  });

  it("preserves user documents on uninstall and refuses to replace an existing app", async () => {
    await mkdir(bundle, { recursive: true });
    const document = path.join(bundle, "document");
    await writeFile(document, "existing");
    await expect(run("install")).rejects.toThrow("already exists");
    expect(await readFile(document, "utf8")).toBe("existing");
    await rm(bundle, { recursive: true });
    await run("install");
    const data = path.join(root, "workflow-draft");
    await writeFile(data, "draft");
    await run("uninstall");
    await expect(stat(bundle)).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(registration)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(data, "utf8")).toBe("draft");
    expect(installed).toBe(false);
  });
});
