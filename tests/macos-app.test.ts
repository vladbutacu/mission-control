import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
    home = await mkdtemp(path.join(tmpdir(), "mission-control-app-"));
    root = path.join(home, "Runtime & Data");
    packageRoot = path.join(home, "Installed Package");
    bundle = path.join(home, "Applications", "Mission Control.app");
    registration = path.join(home, "Library", "LaunchAgents", "io.github.vladbutacu.mission-control.plist");
    installed = false;
    menuLoaded = false;
    await ensureHarnessRepository(root);
    for (const dir of ["bin", "dist/ui"]) await mkdir(path.join(packageRoot, dir), { recursive: true });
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
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file !== "/bin/launchctl") return "";
      const [operation, target] = args as string[];
      if (args?.some(value => String(value).match(/mission-control\.menu(?:\.plist)?$/))) {
        if (operation === "print" && !menuLoaded) throw new Error("Missing");
        if (operation === "bootstrap") menuLoaded = true;
        if (operation === "bootout") menuLoaded = false;
        return "status";
      }
      if (operation === "print" && target?.includes(".mission-control") && !installed) throw new Error("Missing");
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
