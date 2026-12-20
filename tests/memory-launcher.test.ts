import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { resolveMissionControlLauncher, writeLaunchExtensions } from "../src/mcp/launcher.ts";
import { retiredLaunch, retiredName } from "./helpers/retired-client.ts";

let harnessRoot: string;
beforeEach(async () => {
  harnessRoot = await mkdtemp(path.join(tmpdir(), "memory-launch-"));
  await ensureHarnessRepository(harnessRoot);
});
afterEach(async () => {
  await rm(harnessRoot, { recursive: true, force: true });
});

function options(adapter: string) {
  return {
    tool: builtinAgentConfigBundle().tools.find((tool) => tool.adapter === adapter)!,
    harnessRoot,
    runDir: path.join(harnessRoot, "data", "runs", "one"),
    runId: "one",
    projectId: "project",
    cwd: harnessRoot,
    extensions: [],
    enabledExtensionIds: []
  };
}

it("forwards the session by name only for Codex", async () => {
  const result = await writeLaunchExtensions(options("codex"));
  expect(result.cliArgs).toContain('mcp_servers.mission-control.env_vars=["HARNESS_PROJECT_SESSION"]');
  expect(result.env).not.toHaveProperty("HARNESS_PROJECT_SESSION");
});

it.each(["claude", "opencode"])("upgrades only an exact generated %s registration", async (adapter) => {
  const opts = options(adapter);
  const claude = adapter === "claude";
  const key = claude ? "mcpServers" : "mcp";
  const file = path.join(opts.runDir, claude ? "mcp-config.json" : "opencode-mcp.json");
  const launch = resolveMissionControlLauncher();
  const env = { HARNESS_ROOT: harnessRoot, HARNESS_RUN_ID: "one", HARNESS_PROJECT_ID: "project" };
  function entry({ command, args }: typeof launch, scope = env) {
    return claude ? { command, args, env: scope } :
      { type: "local", command: [command, ...args], environment: scope, enabled: true };
  }
  const old = retiredLaunch(launch);
  const sibling = { command: "external" };
  const config = (servers: unknown) => ({ custom: true, [key]: servers });
  await mkdir(opts.runDir, { recursive: true });
  for (const edited of [
    "{", "null", JSON.stringify(config([])), JSON.stringify(config({ sibling })),
    JSON.stringify(config({ sibling: entry(old) })),
    JSON.stringify(config({ [retiredName]: entry(old), sibling: null })),
    JSON.stringify(config({ [retiredName]: entry(old), sibling: entry(old) })),
    `{"${key}":{},"${key}":${JSON.stringify({ [retiredName]: entry(old) })}}`,
    JSON.stringify(config({ "mission-control": sibling })),
    JSON.stringify(config({ [retiredName]: entry(old), "mission-control": entry(launch) })),
    ...[
      { ...entry(old), custom: true },
      entry({ ...old, args: [...old.args, "--extra"] }),
      entry({ ...old, command: "external" }),
      entry(old, { ...env, HARNESS_ROOT: "/other" }),
      entry(old, { ...env, HARNESS_PROJECT_ID: "other" }),
      entry(old, { ...env, HARNESS_RUN_ID: "other" })
    ].map((value) => JSON.stringify(config({ [retiredName]: value, sibling })))
  ]) {
    await writeFile(file, edited);
    await expect(writeLaunchExtensions(opts)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(edited);
  }
  await writeFile(file, JSON.stringify(config({ [retiredName]: entry(old), sibling })));
  const expected = config({ "mission-control": entry(launch), sibling });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await writeLaunchExtensions(opts);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    if (!claude) expect(JSON.parse(result.env["OPENCODE_CONFIG_CONTENT"]!)).toEqual(expected);
  }
});
