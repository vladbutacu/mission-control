import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("installs server imports and encrypted storage when optional dependencies are omitted", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  for (const name of ["@earendil-works/pi-agent-core", "@journeyapps/sqlcipher"]) {
    expect(manifest.dependencies[name]).toBeTruthy();
    expect(lock.packages[""].dependencies[name]).toBe(manifest.dependencies[name]);
    expect(lock.packages["node_modules/" + name].optional).toBeFalsy();
  }
});

it("enforces the required Pi runtime at installation and both startup entry points", async () => {
  const { spawnSync } = await import("node:child_process");
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const minimum = lock.packages["node_modules/@earendil-works/pi-agent-core"].engines.node;
  expect(JSON.parse(readFileSync("package.json", "utf8")).engines.node).toBe(minimum);
  expect(lock.packages[""].engines.node).toBe(minimum);
  for (const version of ["22.18.0", "22.19.0", "23.0.0"]) {
    const script = 'Object.defineProperty(process.versions, "node", { value: "' + version + '" }); await import("./scripts/check-node.mjs");';
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script]);
    expect(result.status).toBe(version === "22.18.0" ? 1 : 0);
  }
  expect(readFileSync("bin/mc.js", "utf8")).toContain("scripts/check-node.mjs");
});

it("keeps the minimum Node package check and all Linux gates independent of macOS", () => {
  const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  expect(jobs.check.needs).toEqual(["quality", "integration", "packed", "node26-from-source"]);
  for (const job of Object.values(jobs)) expect(job).toMatchObject({ "runs-on": "ubuntu-latest" });
  expect(jobs.packed.steps).toContainEqual(expect.objectContaining({ with: expect.objectContaining({ "node-version": "22.19.0" }) }));
  expect(jobs.packed.steps).toContainEqual({ run: "npm run test:packed" });
});

it("runs macOS assistant and packed installation checks on pull requests, main and on demand", () => {
  const workflow = parse(readFileSync(".github/workflows/macos.yml", "utf8"));
  expect(workflow.on).toEqual({ push: { branches: ["main"] }, pull_request: null, workflow_dispatch: null });
  const job = workflow.jobs.packed;
  expect(job["runs-on"]).toBe("macos-latest");
  expect(job.steps).toContainEqual(expect.objectContaining({
    run: "node .agents/skills/isolated-test-gate/scripts/run.mjs focus tests/assistant-*.test.ts tests/assistant-*.test.tsx"
  }));
  expect(job.steps).toContainEqual({ run: "npm run test:packed" });
});

it("starts native release PR checks without dispatching duplicate workflows", () => {
  const { jobs } = parse(readFileSync(".github/workflows/release.yml", "utf8"));
  const release = jobs.release;
  expect(release.permissions.actions).toBeUndefined();
  expect(release.environment).toBe("release");
  expect(release.steps.some((step: { run?: string }) => step.run?.includes("gh workflow run"))).toBe(false);
  const app = release.steps.find((step: { id?: string }) => step.id === "release-app");
  expect(app.with["permission-contents"]).toBe("write");
  expect(app.with["permission-pull-requests"]).toBe("write");
  expect(app.with.owner).toBeUndefined();
  const version = release.steps.find((step: { id?: string }) => step.id === "version");
  expect(version.with["github-token"]).toContain("steps.release-app.outputs.token");
});
