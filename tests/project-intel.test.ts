import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { gatherProjectIntel } from "../src/core/projects/intel.ts";
import { discoverProjectGuidance, selectProjectGuidance } from "../src/core/projects/intel-guidance.ts";
import { formatSelectedGuidance, reviewerGuidanceFromBase } from "../src/daemon/processor.ts";

const execFileAsync = promisify(execFile);

describe("gatherProjectIntel", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-intel-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it("detects Python tooling from pyproject.toml [tool.*] sections", async () => {
    await writeFile(
      path.join(root, "pyproject.toml"),
      [
        "[project]",
        'name = "svc"',
        "",
        "[tool.pytest.ini_options]",
        "testpaths = [\"tests\"]",
        "",
        "[tool.ruff]",
        "line-length = 100",
        "",
        "[tool.mypy]",
        "strict = true"
      ].join("\n"),
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    expect(intel.markers.map((m) => m.path)).toContain("pyproject.toml");
    expect(intel.markers.find((m) => m.path === "pyproject.toml")?.stack).toBe("python");

    const cmds = intel.commands.map((c) => c.command);
    expect(cmds).toContain("pytest");
    expect(cmds).toContain("ruff check .");
    expect(cmds).toContain("mypy .");

    const pytest = intel.commands.find((c) => c.command === "pytest");
    expect(pytest?.category).toBe("test");
    expect(pytest?.source).toContain("pyproject.toml [tool.pytest]");
  });

  it("discovers guidance with provenance and scopes path rules to matching work", async () => {
    await mkdir(path.join(root, ".github/instructions"), { recursive: true });
    await mkdir(path.join(root, ".claude/rules"), { recursive: true });
    await mkdir(path.join(root, ".agents/skills/review"), { recursive: true });
    await writeFile(path.join(root, "AGENTS.md"), "Root guidance", "utf8");
    await writeFile(path.join(root, "CONTRIBUTING.md"), "Run checks", "utf8");
    await writeFile(path.join(root, ".github/instructions/frontend.instructions.md"), "---\napplyTo: src/ui/**\n---\nUI guidance", "utf8");
    await writeFile(path.join(root, ".claude/rules/backend.md"), "---\npaths: [\"src/server/**/*.ts\"]\n---\nBackend guidance", "utf8");
    await writeFile(path.join(root, ".agents/skills/review/SKILL.md"), "Review skill", "utf8");

    const intel = await gatherProjectIntel(root);
    expect(intel.guidance.map((source) => source.path)).toEqual(expect.arrayContaining([
      "AGENTS.md", "CONTRIBUTING.md", ".github/instructions/frontend.instructions.md", ".claude/rules/backend.md", ".agents/skills/review/SKILL.md"
    ]));
    expect(selectProjectGuidance(intel.guidance, ["src/ui/app.tsx"]).map((source) => source.path)).toContain(".github/instructions/frontend.instructions.md");
    expect(selectProjectGuidance(intel.guidance, ["src/server/api/index.ts"]).map((source) => source.path)).toContain(".claude/rules/backend.md");
    expect(selectProjectGuidance(intel.guidance, ["src/server/index.ts"]).map((source) => source.path)).toContain(".claude/rules/backend.md");
    expect(selectProjectGuidance(intel.guidance, ["src/server/index.ts"]).map((source) => source.path)).not.toContain(".github/instructions/frontend.instructions.md");
    expect(selectProjectGuidance(intel.guidance, []).map((source) => source.path)).not.toContain(".github/instructions/frontend.instructions.md");
  });

  it("splits Copilot applyTo comma-separated globs and matches each independently", async () => {
    await mkdir(path.join(root, ".github/instructions"), { recursive: true });
    await writeFile(
      path.join(root, ".github/instructions/typescript.instructions.md"),
      '---\napplyTo: "**/*.ts,**/*.tsx"\n---\nTypeScript guidance',
      "utf8"
    );
    const source = (await gatherProjectIntel(root)).guidance[0]!;
    expect(source.patterns).toEqual(["**/*.ts", "**/*.tsx"]);
    expect(selectProjectGuidance([source], ["src/app.ts"]).map((item) => item.path)).toEqual([source.path]);
    expect(selectProjectGuidance([source], ["src/app.tsx"]).map((item) => item.path)).toEqual([source.path]);
    expect(selectProjectGuidance([source], ["src/app.vue"])).toEqual([]);
  });

  it("matches Claude brace globs and preserves commas inside scalar alternatives", async () => {
    await mkdir(path.join(root, ".claude/rules"), { recursive: true });
    await writeFile(
      path.join(root, ".claude/rules/ui.md"),
      '---\npaths: "src/**/*.{ts,tsx}, tests/**/*.test.{ts,tsx}"\n---\nUI guidance',
      "utf8"
    );
    const sources = await discoverProjectGuidance(root);
    const ui = sources.find((source) => source.path === ".claude/rules/ui.md")!;
    expect(ui.patterns).toEqual(["src/**/*.{ts,tsx}", "tests/**/*.test.{ts,tsx}"]);
    expect(selectProjectGuidance([ui], ["src/ui/app.tsx"]).map((source) => source.path)).toEqual([ui.path]);
    expect(selectProjectGuidance([ui], ["tests/ui.test.tsx"]).map((source) => source.path)).toEqual([ui.path]);
    expect(selectProjectGuidance([ui], ["src/ui/app.vue"])).toEqual([]);
  });

  it("diagnoses malformed skill metadata without blocking other guidance", async () => {
    await writeFile(path.join(root, "AGENTS.md"), "Keep the task defaults.", "utf8");
    await mkdir(path.join(root, ".agents/skills/broken"), { recursive: true });
    await writeFile(
      path.join(root, ".agents/skills/broken/SKILL.md"),
      "---\nname: broken\ndescription: *missing\n---\nBroken skill body.",
      "utf8"
    );

    const sources = await discoverProjectGuidance(root);
    const selected = selectProjectGuidance(sources, [], "unrelated task");
    expect(selected.map((source) => source.path)).toContain("AGENTS.md");
    expect(sources.find((source) => source.path.endsWith("SKILL.md"))?.diagnostic).toContain("metadata");
  });

  it("reports malformed scoped guidance and refreshes edited content", async () => {
    await mkdir(path.join(root, ".github/instructions"), { recursive: true });
    const file = path.join(root, ".github/instructions/broken.instructions.md");
    await writeFile(file, "missing frontmatter", "utf8");
    let source = (await gatherProjectIntel(root)).guidance.find((item) => item.path.endsWith("broken.instructions.md"));
    expect(source?.diagnostic).toContain("applyTo");
    expect(selectProjectGuidance([source!], ["src/app.ts"]).length).toBe(0);
    await writeFile(file, "---\napplyTo: src/**\n---\nupdated", "utf8");
    source = (await gatherProjectIntel(root)).guidance.find((item) => item.path.endsWith("broken.instructions.md"));
    expect(source?.content).toContain("updated");
    expect(source?.diagnostic).toBeUndefined();
  });

  it("keeps Claude YAML block paths scoped and reports invalid path metadata", async () => {
    await mkdir(path.join(root, ".claude/rules"), { recursive: true });
    await writeFile(path.join(root, ".claude/rules/ui.md"), "---\npaths:\n  - src/ui/**\n  - components/**\n---\nUI only", "utf8");
    await writeFile(path.join(root, ".claude/rules/broken.md"), "---\npaths: [1]\n---\nInvalid", "utf8");

    const sources = await gatherProjectIntel(root);
    const ui = sources.guidance.find((source) => source.path.endsWith("ui.md"))!;
    const broken = sources.guidance.find((source) => source.path.endsWith("broken.md"))!;
    expect(ui.patterns).toEqual(["src/ui/**", "components/**"]);
    expect(ui.scope).toBe("path-pattern");
    expect(selectProjectGuidance([ui], ["src/ui/button.tsx"]).map((source) => source.path)).toEqual([".claude/rules/ui.md"]);
    expect(selectProjectGuidance([ui], ["src/server/api.ts"]).map((source) => source.path)).toEqual([]);
    expect(selectProjectGuidance([ui], []).map((source) => source.path)).toEqual([]);
    expect(broken.scope).toBe("path-pattern");
    expect(broken.diagnostic).toContain("paths");
    expect(selectProjectGuidance([broken], []).map((source) => source.path)).toEqual([]);
    expect(selectProjectGuidance([broken], ["."]).map((source) => source.path)).toEqual([]);
  });

  it("includes scoped guidance for repository-root work and rejects malformed Claude frontmatter", async () => {
    await mkdir(path.join(root, ".claude/rules"), { recursive: true });
    await writeFile(path.join(root, ".claude/rules/root.md"), "---\npaths: src/**\n---\nScoped", "utf8");
    await writeFile(path.join(root, ".claude/rules/broken.md"), "---\npaths: src/**\nBroken frontmatter", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const selected = selectProjectGuidance(sources, ["."]);
    expect(selected.map((source) => source.path)).not.toContain(".claude/rules/root.md");
    expect(selected.map((source) => source.path)).not.toContain(".claude/rules/broken.md");
    expect(sources.find((source) => source.path.endsWith("broken.md"))?.diagnostic).toContain("paths");
  });

  it("lists nested directory guidance as a deferred reference for repository-root tasks", async () => {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src/AGENTS.md"), "Source-only instructions", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const prompt = formatSelectedGuidance(sources, { title: "Update repository", description: "" }, ["."]);
    expect(prompt).toContain("src/AGENTS.md");
    expect(prompt).toContain("directory: src");
    expect(prompt).not.toContain("Source-only instructions");
  });

  it("references scoped guidance for files discovered during implementation", async () => {
    await mkdir(path.join(root, ".github/instructions"), { recursive: true });
    await writeFile(path.join(root, ".github/instructions/ui.instructions.md"), "---\napplyTo: src/ui/**\n---\nUse accessible controls.", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const prompt = formatSelectedGuidance(sources, { title: "Update repository", description: "" }, [], true);
    expect(prompt).toContain("When implementation discovers a file, check these path patterns and directory scopes.");
    expect(prompt).toContain(".github/instructions/ui.instructions.md");
    expect(prompt).not.toContain("Use accessible controls.");
  });

  it("keeps path-pattern bodies out of repository-level implementation prompts", async () => {
    await mkdir(path.join(root, ".github/instructions"), { recursive: true });
    await writeFile(path.join(root, ".github/instructions/ui.instructions.md"), "---\napplyTo: src/ui/**\n---\nFrontend-only rule.", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const prompt = formatSelectedGuidance(sources, { title: "Update repository", description: "Backend cleanup" }, [], true);
    expect(prompt).toContain(".github/instructions/ui.instructions.md");
    expect(prompt).not.toContain("Frontend-only rule.");
  });

  it("reports overlaps among repository-wide guidance sources", async () => {
    await writeFile(path.join(root, "AGENTS.md"), "Use npm.", "utf8");
    await writeFile(path.join(root, "CLAUDE.md"), "Use pnpm.", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const prompt = formatSelectedGuidance(sources, { title: "Update repository", description: "" }, ["."]);
    expect(prompt).toContain("Potential overlap: AGENTS.md, CLAUDE.md");
  });

  it("explains nested instruction precedence and reports overlapping scoped sources", async () => {
    await mkdir(path.join(root, "src/ui"), { recursive: true });
    await mkdir(path.join(root, ".claude/rules"), { recursive: true });
    await writeFile(path.join(root, "AGENTS.md"), "Use npm.", "utf8");
    await writeFile(path.join(root, "src/AGENTS.md"), "Use pnpm.", "utf8");
    await writeFile(path.join(root, ".claude/rules/ui.md"), "---\npaths: src/**\n---\nKeep UI accessible.", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const prompt = formatSelectedGuidance(sources, { title: "Update UI", description: "" }, ["src/ui/button.tsx"]);
    expect(prompt).toContain("more deeply nested directory guidance takes precedence");
    expect(prompt).toContain("Potential overlap: .claude/rules/ui.md, AGENTS.md, src/AGENTS.md");
    expect(prompt).toContain("Keep UI accessible.");
  });

  it("defers sibling nested guidance when the target is their ancestor directory", async () => {
    await mkdir(path.join(root, "src/ui"), { recursive: true });
    await mkdir(path.join(root, "src/server"), { recursive: true });
    await writeFile(path.join(root, "src/ui/AGENTS.md"), "UI-only instructions", "utf8");
    await writeFile(path.join(root, "src/server/AGENTS.md"), "Server-only instructions", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    const prompt = formatSelectedGuidance(sources, { title: "Update source", description: "" }, ["src"]);
    expect(prompt).toContain("src/ui/AGENTS.md");
    expect(prompt).toContain("src/server/AGENTS.md");
    expect(prompt).not.toContain("UI-only instructions");
    expect(prompt).not.toContain("Server-only instructions");
    expect(prompt).toContain("Informational only. Do not open these paths during review.");
  });

  it("continues reviewer guidance when the base exists only as a remote ref", async () => {
    await execFileAsync("git", ["init", "-q", "-b", "feature"], { cwd: root });
    await writeFile(path.join(root, "AGENTS.md"), "Trusted instructions", "utf8");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "AGENTS.md"], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base"], { cwd: root });
    await execFileAsync("git", ["update-ref", "refs/remotes/origin/HEAD", "HEAD"], { cwd: root });
    await execFileAsync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"], { cwd: root });
    await execFileAsync("git", ["update-ref", "refs/remotes/origin/develop", "HEAD"], { cwd: root });
    expect((await reviewerGuidanceFromBase(root)).find((source) => source.path === "AGENTS.md")?.content).toContain("Trusted instructions");
  });

  it("continues review dispatch when the trusted base has no merge base", async () => {
    await execFileAsync("git", ["init", "-q", "-b", "feature"], { cwd: root });
    await writeFile(path.join(root, "file.txt"), "feature", "utf8");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "."], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "feature"], { cwd: root });
    await execFileAsync("git", ["checkout", "--orphan", "unrelated-base"], { cwd: root });
    await writeFile(path.join(root, "base.txt"), "base", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base"], { cwd: root });
    const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    await execFileAsync("git", ["update-ref", "refs/remotes/origin/develop", base], { cwd: root });
    await execFileAsync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"], { cwd: root });
    await execFileAsync("git", ["checkout", "feature"], { cwd: root });
    await expect(reviewerGuidanceFromBase(root)).resolves.toEqual([]);
  });

  it("continues reading committed guidance after one source exceeds git show buffer", async () => {
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: root });
    await writeFile(path.join(root, "AGENTS.md"), "x".repeat(1024 * 1024 + 1), "utf8");
    await writeFile(path.join(root, "CLAUDE.md"), "Readable guidance", "utf8");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "."], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base"], { cwd: root });
    await execFileAsync("git", ["checkout", "-qb", "feature"], { cwd: root });
    const sources = await reviewerGuidanceFromBase(root);
    expect(sources.find((source) => source.path === "CLAUDE.md")?.content).toContain("Readable guidance");
    expect(sources.find((source) => source.path === "AGENTS.md")?.diagnostic).toContain("Unable to read guidance file");
  });

  it("loads reviewer guidance from the committed revision instead of worktree edits", async () => {
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync("git", ["checkout", "-b", "main"], { cwd: root });
    await writeFile(path.join(root, "AGENTS.md"), "Trusted instructions", "utf8");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "AGENTS.md"], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base"], { cwd: root });
    const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    await execFileAsync("git", ["checkout", "-b", "feature"], { cwd: root });
    await writeFile(path.join(root, "AGENTS.md"), "Proposed instructions", "utf8");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "AGENTS.md"], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "change guidance"], { cwd: root });
    const mergeBase = (await execFileAsync("git", ["merge-base", "HEAD", "main"], { cwd: root })).stdout.trim();
    expect(mergeBase).toBe(base);
    const sources = await reviewerGuidanceFromBase(root);
    expect(sources.find((source) => source.path === "AGENTS.md")?.content).toContain("Trusted instructions");
    expect(sources.find((source) => source.path === "AGENTS.md")?.content).not.toContain("Proposed instructions");
  });

  it("omits reviewer guidance when the checkout has no distinct base branch", async () => {
    await execFileAsync("git", ["init", "-q", "-b", "feature"], { cwd: root });
    await writeFile(path.join(root, "AGENTS.md"), "Branch instructions", "utf8");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "AGENTS.md"], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "reviewed branch"], { cwd: root });
    expect(await reviewerGuidanceFromBase(root)).toEqual([]);
  });

  it("defers scoped guidance when only a directory target is known", async () => {
    await mkdir(path.join(root, ".github/instructions"), { recursive: true });
    await mkdir(path.join(root, "src/ui"), { recursive: true });
    await writeFile(path.join(root, "src/ui/AGENTS.md"), "UI only", "utf8");
    await writeFile(path.join(root, ".github/instructions/ui.instructions.md"), "---\napplyTo: src/ui/**\n---\nScoped UI", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    expect(selectProjectGuidance(sources, ["src/ui"]).map((source) => source.path)).toEqual([]);
    expect(selectProjectGuidance(sources, ["src/ui/button.tsx"]).map((source) => source.path)).toEqual([
      ".github/instructions/ui.instructions.md", "src/ui/AGENTS.md"
    ]);
  });

  it("rejects Claude rule frontmatter that is not a mapping", async () => {
    await mkdir(path.join(root, ".claude/rules"), { recursive: true });
    await writeFile(path.join(root, ".claude/rules/list.md"), "---\n- paths: src/**\n---\nBad", "utf8");
    const source = (await gatherProjectIntel(root)).guidance.find((item) => item.path.endsWith("list.md"))!;
    expect(source.scope).toBe("path-pattern");
    expect(source.diagnostic).toContain("paths");
    expect(selectProjectGuidance([source], ["src/index.ts"]).map((item) => item.path)).toEqual([]);
  });

  it("treats conventional nested contribution guides as repository-wide", async () => {
    await mkdir(path.join(root, ".github"), { recursive: true });
    await mkdir(path.join(root, "docs"), { recursive: true });
    await writeFile(path.join(root, ".github/CONTRIBUTING.md"), "GitHub contribution guidance", "utf8");
    await writeFile(path.join(root, "docs/CONTRIBUTING.md"), "Docs contribution guidance", "utf8");
    const sources = (await gatherProjectIntel(root)).guidance;
    expect(selectProjectGuidance(sources, ["src/main.ts"]).map((item) => item.path)).toEqual([
      ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md"
    ]);
  });

  it("matches complete hyphenated skill invocations", async () => {
    await mkdir(path.join(root, ".agents/skills/isolated-test-gate"), { recursive: true });
    await writeFile(path.join(root, ".agents/skills/isolated-test-gate/SKILL.md"), "Gate", "utf8");
    const sources = await gatherProjectIntel(root);
    expect(selectProjectGuidance(sources.guidance, [], "Use isolated-test-gate").map((source) => source.path))
      .toContain(".agents/skills/isolated-test-gate/SKILL.md");
    expect(selectProjectGuidance(sources.guidance, [], "Use my-isolated-test-gate2").map((source) => source.path))
      .not.toContain(".agents/skills/isolated-test-gate/SKILL.md");
    expect(selectProjectGuidance(sources.guidance, [], "Use my-isolated-test-gate-extra").map((source) => source.path))
      .not.toContain(".agents/skills/isolated-test-gate/SKILL.md");
  });

  it("selects a skill from its declared relevance description", async () => {
    await mkdir(path.join(root, ".agents/skills/isolated-test-gate"), { recursive: true });
    await writeFile(path.join(root, ".agents/skills/isolated-test-gate/SKILL.md"), "---\nname: isolated-test-gate\ndescription: Use for checks with a clean disposable harness root.\n---\nRun isolated.", "utf8");
    const sources = await gatherProjectIntel(root);
    expect(selectProjectGuidance(sources.guidance, [], "Verify changes with a clean disposable harness root.").map((source) => source.path))
      .toContain(".agents/skills/isolated-test-gate/SKILL.md");
  });

  it("selects skills by task terms and applies directory guidance to directory targets", async () => {
    await mkdir(path.join(root, "src/ui"), { recursive: true });
    await mkdir(path.join(root, ".agents/skills/ui"), { recursive: true });
    await mkdir(path.join(root, ".agents/skills/release"), { recursive: true });
    await writeFile(path.join(root, "src/AGENTS.md"), "Source instructions", "utf8");
    await writeFile(path.join(root, ".agents/skills/ui/SKILL.md"), "UI skill", "utf8");
    await writeFile(path.join(root, ".agents/skills/release/SKILL.md"), "Release skill", "utf8");
    const sources = await gatherProjectIntel(root);
    const selected = selectProjectGuidance(sources.guidance, ["src/"], "Update UI components");
    expect(selected.map((source) => source.path)).not.toContain("src/AGENTS.md");
    expect(selected.map((source) => source.path)).toContain(".agents/skills/ui/SKILL.md");
    expect(selected.map((source) => source.path)).not.toContain(".agents/skills/release/SKILL.md");
    expect(selectProjectGuidance(sources.guidance, [], "Update ui_components").map((source) => source.path))
      .not.toContain(".agents/skills/ui/SKILL.md");
    expect(selectProjectGuidance(sources.guidance, ["."], "Update UI components").map((source) => source.path)).not.toContain("src/AGENTS.md");
  });

  it("refreshes guidance inventory after a source is removed", async () => {
    const file = path.join(root, "GEMINI.md");
    await writeFile(file, "first", "utf8");
    expect((await gatherProjectIntel(root)).guidance.map((source) => source.path)).toContain("GEMINI.md");
    await rm(file);
    expect((await gatherProjectIntel(root)).guidance.map((source) => source.path)).not.toContain("GEMINI.md");
  });

  it("prefixes Python commands with the declared runner (uv.lock -> uv run)", async () => {
    await writeFile(
      path.join(root, "pyproject.toml"),
      "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "utf8"
    );
    await writeFile(path.join(root, "uv.lock"), "", "utf8");

    const intel = await gatherProjectIntel(root);
    expect(intel.commands.map((c) => c.command)).toContain("uv run pytest");
    expect(intel.markers.map((m) => m.path)).toContain("uv.lock");
  });

  it("detects package.json scripts with the lockfile-selected package manager", async () => {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { lint: "eslint .", test: "vitest run", typecheck: "tsc --noEmit" } }),
      "utf8"
    );
    await writeFile(path.join(root, "package-lock.json"), "{}", "utf8");

    const intel = await gatherProjectIntel(root);
    const cmds = intel.commands.map((c) => c.command);
    expect(cmds).toContain("npm run -s lint");
    expect(cmds).toContain("npm run -s test");
    expect(cmds).toContain("npm run -s typecheck");
    expect(intel.commands.find((c) => c.command === "npm run -s lint")?.source).toContain("package.json");
  });

  it("uses yarn when yarn.lock is present", async () => {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { lint: "eslint ." } }),
      "utf8"
    );
    await writeFile(path.join(root, "yarn.lock"), "", "utf8");

    const intel = await gatherProjectIntel(root);
    expect(intel.commands.map((c) => c.command)).toContain("yarn run lint");
  });

  it("detects canonical Makefile targets", async () => {
    await writeFile(path.join(root, "Makefile"), "lint:\n\truff check .\n\ntest:\n\tpytest\n\nhelp:\n\t@echo hi\n", "utf8");

    const intel = await gatherProjectIntel(root);
    const cmds = intel.commands.map((c) => c.command);
    expect(cmds).toContain("make lint");
    expect(cmds).toContain("make test");
    // Non-canonical targets (help) are not promoted to gate commands.
    expect(cmds).not.toContain("make help");
    expect(intel.commands.find((c) => c.command === "make test")?.source).toContain("Makefile target `test`");
  });

  it("collects build/test/lint commands mentioned in docs", async () => {
    await writeFile(
      path.join(root, "README.md"),
      ["# Project", "", "Run tests:", "", "```", "npm test", "```", "", "Build with `npm run build`."].join("\n"),
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const readme = intel.docs.find((d) => d.path === "README.md");
    expect(readme).toBeTruthy();
    const all = readme!.commands.join(" ");
    expect(all).toContain("npm test");
    expect(all).toContain("npm run build");
  });

  it("collects root-level DEVELOPMENT.md and DEVELOPING.md as contributor docs", async () => {
    // The DOC_GLOB filename allowlist must match the develop family beyond the bare
    // `develop` token: DEVELOPMENT.md / DEVELOPING.md are common homes for the build,
    // test, and lint instructions the synthesis fallback relies on. A trailing \b on
    // the `develop` alternation silently drops them, degrading the gate to incomplete
    // for a repo that genuinely documents its commands.
    await writeFile(
      path.join(root, "DEVELOPMENT.md"),
      ["## Developing", "", "```", "npm test", "npm run lint", "```"].join("\n"),
      "utf8"
    );
    await writeFile(
      path.join(root, "DEVELOPING.md"),
      "Build with `npm run build`.\n",
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const paths = intel.docs.map((d) => d.path);
    expect(paths).toContain("DEVELOPMENT.md");
    expect(paths).toContain("DEVELOPING.md");

    const dev = intel.docs.find((d) => d.path === "DEVELOPMENT.md");
    expect(dev).toBeTruthy();
    expect(dev!.commands.join(" ")).toContain("npm test");
  });

  it("collects build/test/lint commands from docs/ and .github/ subdirectories", async () => {
    await mkdir(path.join(root, "docs"), { recursive: true });
    await mkdir(path.join(root, ".github"), { recursive: true });
    await writeFile(
      path.join(root, "docs", "development.md"),
      ["## Developing", "", "```", "npm test", "npm run lint", "```"].join("\n"),
      "utf8"
    );
    // A docs file named after a build concept, not in the root DOC_GLOB allowlist,
    // must still be found because the docs/ directory signals documentation.
    await writeFile(path.join(root, "docs", "build.md"), "Build with `npm run build`.\n", "utf8");
    await writeFile(
      path.join(root, ".github", "CONTRIBUTING.md"),
      "Run `npm run typecheck` before pushing.\n",
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const paths = intel.docs.map((d) => d.path);
    expect(paths).toContain("docs/development.md");
    expect(paths).toContain("docs/build.md");
    expect(paths).toContain(".github/CONTRIBUTING.md");

    const dev = intel.docs.find((d) => d.path === "docs/development.md");
    expect(dev).toBeTruthy();
    expect(dev!.commands.join(" ")).toContain("npm test");
    expect(dev!.commands.join(" ")).toContain("npm run lint");
  });

  it("ignores non-doc files and build output while scanning doc directories", async () => {
    await mkdir(path.join(root, "docs", "node_modules", "some-pkg"), { recursive: true });
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    // Build output and CI yaml are not documentation and must be skipped.
    await writeFile(path.join(root, "docs", "node_modules", "some-pkg", "readme.md"), "lint: eslint .\n", "utf8");
    await writeFile(path.join(root, ".github", "workflows", "ci.yml"), "- run: pytest\n", "utf8");

    const intel = await gatherProjectIntel(root);
    expect(intel.docs).toEqual([]);
    // CI yaml is still harvested by the dedicated CI scan, not the docs scan.
    expect(intel.ci.map((c) => c.command)).toContain("pytest");
  });

  it("collects run: steps from CI workflows", async () => {
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    await writeFile(
      path.join(root, ".github", "workflows", "ci.yml"),
      ["jobs:", "  build:", "    steps:", "      - run: pytest", "      - run: ruff check ."].join("\n"),
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const cmds = intel.ci.map((c) => c.command);
    expect(cmds).toContain("pytest");
    expect(cmds).toContain("ruff check .");
    expect(intel.ci.find((c) => c.command === "pytest")?.source).toContain("CI");
  });

  it("collects commands from multi-line run: | block-scalar steps", async () => {
    // The dominant real-world CI shape indents the shell under `run: |`. Those
    // indented lines never contain `run:`, so the block body must be parsed as a
    // sequence of candidate commands rather than skipped as non-`run:` lines.
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    await writeFile(
      path.join(root, ".github", "workflows", "ci.yml"),
      [
        "jobs:",
        "  build:",
        "    steps:",
        "      - run: |",
        "          npm ci",
        "          npm test"
      ].join("\n"),
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const cmds = intel.ci.map((c) => c.command);
    expect(cmds).toContain("npm ci");
    expect(cmds).toContain("npm test");
  });

  it("terminates a run: | block at the first dedent and keeps later steps", async () => {
    // A block must end where indentation returns to the run: key column, so a
    // following step is collected on its own (not swallowed as block body) and a
    // blank line inside the block does not end it prematurely. The folded `>`
    // indicator opens a block too.
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    await writeFile(
      path.join(root, ".github", "workflows", "ci.yml"),
      [
        "jobs:",
        "  build:",
        "    steps:",
        "      - run: |",
        "          npm ci",
        "",
        "      - run: ruff check .",
        "      - run: >",
        "          npm run build"
      ].join("\n"),
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const cmds = intel.ci.map((c) => c.command);
    // Block body (blank line tolerated) and the folded `>` body are harvested...
    expect(cmds).toContain("npm ci");
    expect(cmds).toContain("npm run build");
    // ...and the inline step after the block is collected separately.
    expect(cmds).toContain("ruff check .");
  });

  it("merges evidence from a mixed repo without duplication or crashing", async () => {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { lint: "eslint .", test: "vitest run" } }),
      "utf8"
    );
    await writeFile(path.join(root, "Makefile"), "typecheck:\n\ttsc --noEmit\n", "utf8");
    await writeFile(
      path.join(root, "pyproject.toml"),
      "[tool.ruff]\nline-length = 100\n",
      "utf8"
    );

    const intel = await gatherProjectIntel(root);
    const cmds = intel.commands.map((c) => c.command);
    // Each stack contributes; nothing is dropped because another stack exists.
    expect(cmds).toContain("npm run -s lint");
    expect(cmds).toContain("make typecheck");
    expect(cmds).toContain("ruff check .");
    // Dedupe keeps one entry per category+command.
    const lintCount = intel.commands.filter((c) => c.category === "lint").length;
    expect(lintCount).toBe(2); // eslint (node) + ruff (python) are distinct commands
  });

  it("produces no evidence (empty intel) for an unrecognized repo — no generic fallback", async () => {
    const intel = await gatherProjectIntel(root);
    expect(intel.markers).toEqual([]);
    expect(intel.commands).toEqual([]);
    expect(intel.docs).toEqual([]);
    expect(intel.ci).toEqual([]);
    expect(intel.summary).toEqual([]);
  });

  it("surfaces detected build-config files generically (nx workspace + maven)", async () => {
    // nx workspace: nx.json + per-project project.json, plus a maven pom alongside.
    await writeFile(path.join(root, "package.json"), "{}");
    await writeFile(path.join(root, "nx.json"), "{}");
    await mkdir(path.join(root, "apps", "reactapp"), { recursive: true });
    await writeFile(path.join(root, "apps", "reactapp", "project.json"), "{}");
    await writeFile(path.join(root, "pom.xml"), "<project/>");

    const intel = await gatherProjectIntel(root);
    expect(intel.buildConfigs).toContain("nx.json");
    expect(intel.buildConfigs).toContain("package.json");
    expect(intel.buildConfigs).toContain("apps/reactapp/project.json");
    expect(intel.buildConfigs).toContain("pom.xml");
  });
});
