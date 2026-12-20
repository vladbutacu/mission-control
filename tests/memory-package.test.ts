import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "memory-package-")));
  await ensureHarnessRepository(root);
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("resolves the package and compiled server from a dist chunk without launcher variables", async () => {
  const bundle = join(root, "dist", "chunk.mjs");
  const server = join(root, "dist", "mission-control-server.js");
  await build({
    bundle: true, platform: "node", format: "esm", packages: "external", outfile: bundle,
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { packageRoot } from "./src/core/inventory/paths.ts";
        import { bundledWorkflowsDir } from "./src/core/workflows/paths.ts";
        import { resolveMissionControlLauncher } from "./src/mcp/launcher.ts";
        console.log(JSON.stringify({
          root: packageRoot(), workflows: bundledWorkflowsDir(), launch: resolveMissionControlLauncher()
        }));
      `
    }
  });
  await symlink(resolve("node_modules"), join(root, "node_modules"), "junction");
  await writeFile(server, "");
  const { stdout } = await promisify(execFile)(process.execPath, [bundle], {
    cwd: root, env: { HOME: root, HARNESS_ROOT: root }
  });
  expect(JSON.parse(stdout)).toEqual({
    root, workflows: join(root, "workflows"), launch: { command: process.execPath, args: [server] }
  });
});

it("retires the generated launcher and map after an incremental build", async () => {
  for (const dir of ["src/mcp", "src/server", "src/core/baseline", "src/assistant/service"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await writeFile(join(root, "src/server/index.ts"), 'export const connect = () => import("../mcp/launcher.ts");');
  await writeFile(join(root, "src/mcp/mission-control-server.ts"), 'console.log("ready")');
  await writeFile(join(root, "src/core/baseline/review-worker.ts"), 'console.log("review")');
  await writeFile(join(root, "src/assistant/service/advisory-worker.ts"), 'console.log("advisory child")');
  await writeFile(join(root, "src/assistant/service/supervisor.ts"), 'console.log("advisory supervisor")');
  const dist = join(root, "dist");
  async function bundle(version: string) {
    await writeFile(join(root, "src/mcp/launcher.ts"), `export const command = "${version}";`);
    await promisify(execFile)(process.execPath, [resolve("scripts/build-server.mjs")], {
      cwd: root, env: { HOME: root, HARNESS_ROOT: root }
    });
    return (await readdir(dist)).filter(name => /^(?:launcher|chunk)-[A-Z0-9]{8}\.js$/.test(name));
  }

  const original = await bundle("earlier command");
  expect(original).toHaveLength(1);
  await writeFile(join(dist, "launcher-local.js"), "custom");
  await writeFile(join(dist, "another-ABCDEFGH.js"), "custom");
  const stale = ["processor-ABCD1234.js", "registry-2345ABCD.js", "stage-agents-CAFE1234.js", "runs-ABC12345.js"];
  for (const name of stale) {
    await writeFile(join(dist, name), 'import "./chunk-ABCDEFGH.js";');
    await writeFile(join(dist, name + ".map"), "{}");
  }
  const current = await bundle("current command");
  expect(current).toHaveLength(1);
  expect(current).not.toEqual(original);
  const shipped = await readdir(dist);
  for (const [name, marker] of [["advisory-worker", "advisory child"], ["advisory-service", "advisory supervisor"]] as const) {
    expect(shipped).toContain(name + ".js.map");
    expect(await readFile(join(dist, name + ".js"), "utf8")).toContain(marker);
  }
  expect(shipped).not.toContain(original[0]);
  expect(shipped).not.toContain(original[0] + ".map");
  for (const obsolete of stale) {
    expect(shipped).not.toContain(obsolete);
    expect(shipped).not.toContain(obsolete + ".map");
  }
  expect(await readFile(join(dist, "another-ABCDEFGH.js"), "utf8")).toBe("custom");
  expect(shipped).toContain(current[0] + ".map");
  expect(await readFile(join(dist, current[0]!), "utf8")).toContain("current command");
  expect(await readFile(join(dist, "launcher-local.js"), "utf8")).toBe("custom");
});
