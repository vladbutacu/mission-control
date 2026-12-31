import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { detectMarkers } from "../projects/intel-markers.ts";

export interface DependencyStep {
  inputs: string[];
  commands: [string, ...string[]][];
  output?: string;
  env?: Record<string, string>;
}

const nodeLocks = new Map([
  ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"], ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"]
]);

async function nodeStep(cwd: string, files: Set<string>): Promise<DependencyStep | undefined> {
  const locks = [...nodeLocks.keys()].filter((name) => files.has(name));
  const pkg = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
  const declared = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
  const choices = declared ? locks.filter((name) => nodeLocks.get(name) === declared) : locks;
  if (choices.length > 1) throw new Error("Multiple Node lockfiles. Declare packageManager in package.json.");
  const lock = choices[0];
  if (!lock) {
    if (locks.length) throw new Error("The packageManager in package.json conflicts with the available lockfiles.");
    if (Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }).length)
      throw new Error("Node dependencies need a lockfile or an on_turn_start setup hook.");
    return;
  }
  const inputs = ["package.json", lock, ".nvmrc", ".node-version", ".npmrc", ".yarnrc.yml", "pnpm-workspace.yaml"]
    .filter((name) => files.has(name));
  switch (nodeLocks.get(lock)) {
    case "npm":
      return { inputs, output: "node_modules", commands: [["npm", "ci", "--prefer-offline", "--no-audit", "--no-fund"]] };
    case "pnpm":
      return { inputs, output: "node_modules", commands: [["pnpm", "install", "--frozen-lockfile"]] };
    case "bun":
      return { inputs, output: "node_modules", commands: [["bun", "install", "--frozen-lockfile"]] };
    case "yarn": {
      const modern = files.has(".yarnrc.yml") || /^yarn@(?:[2-9]|\d{2,})\./.test(pkg.packageManager ?? "");
      return modern
        ? { inputs, commands: [["yarn", "install", "--immutable"]] }
        : { inputs, output: "node_modules", commands: [["yarn", "install", "--frozen-lockfile", "--non-interactive"]] };
    }
  }
}

export async function dependencyPlan(cwd: string): Promise<DependencyStep[]> {
  const { markers } = await detectMarkers(cwd);
  const files = new Set(markers.map((marker) => marker.path));
  const entries = await readdir(cwd, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile()) files.add(entry.name);
    if (entry.isSymbolicLink() && (files.has(entry.name) || nodeLocks.has(entry.name)))
      throw new Error("Refusing a linked dependency input: " + entry.name);
  }
  const steps: DependencyStep[] = [];
  if (files.has("package.json")) {
    const node = await nodeStep(cwd, files);
    if (node) steps.push(node);
  }
  const python = files.has(".python-version") ? [".python-version"] : [];
  if (files.has("pyproject.toml") && files.has("uv.lock")) {
    steps.push({ inputs: ["pyproject.toml", "uv.lock", ...python], output: ".venv", env: { UV_PYTHON_DOWNLOADS: "never" }, commands: [["uv", "sync", "--locked"]] });
  } else if (files.has("pyproject.toml") && files.has("poetry.lock")) {
    steps.push({ inputs: ["pyproject.toml", "poetry.lock", ...python], output: ".venv",
      env: { POETRY_VIRTUALENVS_IN_PROJECT: "true" }, commands: [["poetry", "install", "--no-interaction"]] });
  } else {
    const requirements = ["requirements.txt", "requirements-dev.txt"].filter((file) => files.has(file));
    if (requirements.length) {
      const windows = process.platform === "win32";
      steps.push({ inputs: [...requirements, ...python], output: ".venv", commands: [
        [windows ? "python" : "python3", "-m", "venv", ".venv"],
        [windows ? ".venv/Scripts/python.exe" : ".venv/bin/python", "-m", "pip", "install",
          ...requirements.flatMap((file) => ["-r", file])]
      ] });
    }
  }
  if (files.has("go.mod") && files.has("go.sum"))
    steps.push({ inputs: ["go.mod", "go.sum"], commands: [["go", "mod", "download"]] });
  if (files.has("Cargo.toml") && files.has("Cargo.lock"))
    steps.push({ inputs: ["Cargo.toml", "Cargo.lock"], commands: [["cargo", "fetch", "--locked"]] });
  if (files.has("Gemfile") && files.has("Gemfile.lock"))
    steps.push({ inputs: ["Gemfile", "Gemfile.lock"], output: "vendor/bundle",
      env: { BUNDLE_FROZEN: "true", BUNDLE_PATH: "vendor/bundle" }, commands: [["bundle", "install"]] });
  if (files.has("pom.xml"))
    steps.push({ inputs: files.has("mvnw") ? ["pom.xml", "mvnw"] : ["pom.xml"], commands: [[files.has("mvnw") ? "./mvnw" : "mvn", "-B", "dependency:go-offline"]] });
  const gradle = ["build.gradle", "build.gradle.kts"].find((name) => files.has(name));
  if (gradle) steps.push({ inputs: files.has("gradlew") ? [gradle, "gradlew"] : [gradle], commands: [[files.has("gradlew") ? "./gradlew" : "gradle", "--no-daemon", "dependencies"]] });
  return steps;
}
