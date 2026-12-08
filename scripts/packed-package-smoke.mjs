/* global console, process */
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { workflowSkillIds, writeAgentKitFixture } from "../tests/helpers/agentkit-release.ts";

const execFileAsync = promisify(execFile);
const scratch = await mkdtemp(path.join(os.tmpdir(), "mission-control-package-smoke-"));

try {
  await execFileAsync("npm", ["run", "build"]);
  await execFileAsync("npm", ["run", "build:server"]);
  const { stdout } = await execFileAsync("npm", ["pack", "--json", "--pack-destination", scratch], {
    cwd: process.cwd(),
    maxBuffer: 10 * 1024 * 1024
  });
  const packed = JSON.parse(stdout.trim());
  const files = packed[0].files.map(entry => entry.path);
  const operations = files.filter(file => /^skills\/[^/]+\/SKILL\.md$/.test(file));
  if (!operations.includes("skills/add-agent-cli/SKILL.md") || operations.includes("skills/content-production/SKILL.md") ||
      files.includes("src/core/bootstrap/defaults/skills.ts") || files.includes("tests/helpers/agentkit-release.ts")) {
    throw new Error("The package skill inventory disagrees with workflow ownership.");
  }
  const archive = path.join(scratch, packed[0].filename);
  await execFileAsync("tar", ["-xzf", archive, "-C", scratch]);
  const packageRoot = path.join(scratch, "package");
  if (!files.includes("dist/server.js") || !files.includes("dist/server.js.map")) {
    throw new Error("The packed server or its source map is missing.");
  }
  const icon = await readFile(path.join(packageRoot, "bin", "mission-control.icns"));
  if (icon.subarray(0, 4).toString() !== "icns" || icon.readUInt32BE(4) !== icon.length) {
    throw new Error("The packed macOS app icon is invalid.");
  }
  for (const file of files.filter(file => file.startsWith("dist/") && file.endsWith(".js.map"))) {
    const map = JSON.parse(await readFile(path.join(packageRoot, file), "utf8"));
    if (map.sources.some(source => source.endsWith("/core/bootstrap/defaults/skills.ts"))) {
      throw new Error(`The retired skill seed is still compiled into ${file}.`);
    }
  }
  // Drop devDependencies from the extracted manifest before installing. --omit=dev prunes
  // them from the installed tree but npm still resolves them while building the ideal tree,
  // and npm 10 crashes doing so on this manifest ("Cannot read properties of null (reading
  // 'edgesOut')" from arborist's peer-set walk over vitest). A consumer never sees this: a
  // dependency install reads only "dependencies". Stripping them here makes the resolution
  // match what the smoke test is actually asserting -- the production closure.
  const manifestPath = path.join(packageRoot, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.devDependencies;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await execFileAsync("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: packageRoot,
    maxBuffer: 10 * 1024 * 1024
  });
  process.env.HARNESS_PACKAGE_ROOT = packageRoot;
  const external = process.env.HARNESS_AGENTKIT_TEST_ROOT || path.join(scratch, "agentkit");
  if (!process.env.HARNESS_AGENTKIT_TEST_ROOT) await writeAgentKitFixture(external);
  process.env.HARNESS_AGENTKIT_ROOT = external;

  const { ensureHarnessRepository } = await import(
    pathToFileURL(path.join(packageRoot, "src/core/bootstrap/repository.ts")).href
  );
  const { loadAllWorkflows } = await import(
    pathToFileURL(path.join(packageRoot, "src/core/workflows/cache.ts")).href
  );
  const { listSkills, readSkill } = await import(
    pathToFileURL(path.join(packageRoot, "src/core/catalog/skills-catalog.ts")).href
  );
  const { loadEvalCorpus } = await import(
    pathToFileURL(path.join(packageRoot, "src/core/evals/load.ts")).href
  );

  const runtimeRoot = path.join(scratch, "runtime");
  await ensureHarnessRepository(runtimeRoot);
  const workflows = await loadAllWorkflows(runtimeRoot);
  const skills = await listSkills(runtimeRoot);
  const localEntries = await readdir(path.join(runtimeRoot, "skills"), { withFileTypes: true });
  if (localEntries.some(entry => entry.isDirectory())) throw new Error("Fresh harness copied skills into local state.");
  for (const id of workflowSkillIds) {
    const skill = await readSkill(runtimeRoot, id);
    const expected = operations.includes(`skills/${id}/SKILL.md`) ? "mission-control" : "agentkit";
    if (skill.source !== expected || !skill.content) throw new Error(`Wrong source for ${id}.`);
    if (skill.source === "agentkit" && (!skill.version || !skill.sourceId.includes("/references/"))) throw new Error(`Missing external revision for ${id}.`);
  }
  const corpus = await loadEvalCorpus();
  if (workflows.size === 0 || skills.length === 0 || corpus.cases.length === 0) {
    throw new Error("Packed artifact did not resolve workflows, external skills and evaluation cases.");
  }
  await execFileAsync(process.execPath, [
    "--experimental-strip-types",
    "--disable-warning=ExperimentalWarning",
    path.join(packageRoot, "scripts/baseline-report.mjs"),
    "--root",
    runtimeRoot,
    "--out",
    path.join(scratch, "baseline-out")
  ], { cwd: packageRoot, env: { ...process.env, HARNESS_PACKAGE_ROOT: packageRoot }, maxBuffer: 20 * 1024 * 1024 });
  console.log(`Packed artifact smoke passed: ${workflows.size} workflows, ${skills.length} skills, ${corpus.cases.length} eval cases, baseline command.`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
