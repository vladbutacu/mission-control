import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { docsSidebar } from "../site/.vitepress/sidebar.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const roots: string[] = [];

function fixture(parent: string, files: Record<string, string>): string {
  // A clean checkout has no tmp/ folder yet.
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(path.join(parent, "site-docs-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const withFrontmatter = {
  "docs/index.md": "---\ntitle: Welcome\norder: 1\n---\n# Docs home\n",
  "docs/getting-started/index.md": "---\ntitle: Start here\norder: 0\n---\n# x\n",
  "docs/getting-started/install.md": "---\ntitle: Install it\norder: 2\n---\n# x\n",
  "docs/getting-started/intro.md": "---\ntitle: Intro\norder: 1\n---\n# x\n",
  "docs/guides/one.md": "---\ntitle: First guide\norder: 3\n---\n# y\nSee [install](../getting-started/install.md).\n",
  "kernel/p.md": "# Policy\n",
  "CHANGELOG.md": "# Log\n",
  "README.md": "# Readme\n"
};

describe("site docs sidebar", () => {
  it("orders folders and pages by frontmatter and falls back to the first heading", () => {
    const root = fixture(os.tmpdir(), {
      ...withFrontmatter,
      "docs/reference/api.md": "# HTTP API\n"
    });
    const sidebar = docsSidebar(path.join(root, "docs"));
    expect(sidebar.map((g) => g.text)).toEqual([undefined, "Start here", "Guides", "Reference"]);
    expect(sidebar[1]?.link).toBe("/getting-started/");
    expect(sidebar[0]?.items).toEqual([{ text: "Welcome", link: "/" }]);
    expect(sidebar[1]?.items.map((i) => i.text)).toEqual(["Intro", "Install it"]);
    expect(sidebar[3]?.items).toEqual([{ text: "HTTP API", link: "/reference/api" }]);
  });

  it("reads today's docs without frontmatter", () => {
    const sidebar = docsSidebar(path.join(repoRoot, "docs"));
    const titles = sidebar.flatMap((g) => g.items.map((i) => i.text));
    expect(titles).toContain("Interface reference");
  });
});

describe("site docs build", () => {
  // The fixture sits inside the repository so VitePress can resolve its dependencies.
  it("builds a docs folder with frontmatter, folders and a docs landing page", () => {
    const root = fixture(path.join(repoRoot, "tmp"), withFrontmatter);
    const out = path.join(root, "_site/docs");
    const cli = fileURLToPath(new URL("./bin/vitepress.js", import.meta.resolve("vitepress/package.json")));
    execFileSync(process.execPath, [cli, "build", "site"], {
      cwd: repoRoot,
      env: { ...process.env, SITE_REPO_ROOT: root },
      stdio: "pipe"
    });
    expect(existsSync(path.join(out, "index.html"))).toBe(true);
    expect(existsSync(path.join(out, "getting-started/install.html"))).toBe(true);
    expect(existsSync(path.join(out, "guides/one.html"))).toBe(true);
    expect(existsSync(path.join(out, "mission-control.svg"))).toBe(true);
    const nestedPage = readFileSync(path.join(out, "guides/one.html"), "utf8");
    expect(nestedPage).toMatch(/<link[^>]*rel="icon"[^>]*href="[^"]*\/docs\/mission-control\.svg"/);
    expect(nestedPage).toMatch(/<img[^>]*class="[^"]*logo[^"]*"[^>]*src="[^"]*\/docs\/mission-control\.svg"/);
  }, 60_000);
});

it("links the Sam guide and simulation from the public site", () => {
  const sidebar = docsSidebar(path.join(repoRoot, "docs"));
  expect(sidebar.flatMap(group => group.items).map(item => item.link)).toContain("/guides/sam");
  const home = readFileSync(path.join(repoRoot, "site/home/index.html"), "utf8");
  expect(home).toContain('href="docs/guides/sam.html"');
  expect(home).toContain('href="demo/#/assistant"');
});

it("publishes the package minimum Node version across installation surfaces", () => {
  const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
  const minimum = JSON.parse(read("package.json")).engines.node.slice(2);
  for (const file of ["README.md", "docs/getting-started/install.md"]) {
    expect(read(file).includes(`Node.js \`>=${minimum}\``), file).toBe(true);
  }
  for (const file of ["site/home/index.html", "site/.vitepress/config.ts"]) {
    const versions = Array.from(read(file).matchAll(/Node ([\d.]+) or newer/g), match => match[1]);
    expect(versions, file).toEqual(file.endsWith(".html") ? [minimum, minimum] : [minimum]);
  }
});
