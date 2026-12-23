import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitepress";
import { docsSidebar, pageTitle, type SidebarGroup } from "./sidebar.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// SITE_REPO_ROOT lets a test build a small fixture repository.
const repo = realpathSync(process.env.SITE_REPO_ROOT ?? path.resolve(here, "../.."));
// One variable sets the public path of the whole site (home, docs, demo).
const siteBase = (process.env.SITE_BASE ?? "/mission-control/").replace(/\/?$/, "/");
const repoUrl = "https://github.com/VladButacu/mission-control";

// docs/index.md is the landing page when it exists. Until then the README is.
const docsLanding = existsSync(path.join(repo, "docs/index.md"));

function policies(): SidebarGroup {
  const dir = path.join(repo, "kernel");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : [];
  return {
    text: "Agent policies",
    items: files.map((f) => ({
      text: pageTitle(readFileSync(path.join(dir, f), "utf8"), f),
      link: `/policies/${f.replace(/\.md$/, "")}`
    }))
  };
}

// Only the docs, the README, the agent policies and the changelog are published.
// Every other Markdown file in the repository is left out.
const exclude = [
  "node_modules/**", "src/**", "tests/**", "skills/**", "workflows/**", "scripts/**", "bin/**",
  "mc/**", "dist/**", "_site/**", "site/**", ".*/**",
  ...(docsLanding ? ["README.md"] : []),
  "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "CODE_OF_CONDUCT.md", "SECURITY.md"
];

export default defineConfig({
  title: "Mission Control",
  description: "Documentation for Mission Control, a local-first control panel for AI coding agents.",
  lang: "en-US",
  base: `${siteBase}docs/`,
  srcDir: repo,
  srcExclude: exclude,
  outDir: path.join(repo, "_site/docs"),
  cleanUrls: true,
  vite: { publicDir: path.resolve(here, "../../src/ui/public") },
  appearance: "dark",
  lastUpdated: true,
  rewrites: {
    ...(docsLanding ? {} : { "README.md": "index.md" }),
    "docs/:rest*": ":rest*",
    "kernel/:file": "policies/:file",
    "CHANGELOG.md": "changelog.md"
  },
  markdown: {
    config(md) {
      // Published paths drop docs/, rename kernel/ to policies/ and put the README at the
      // docs root. Links between repository files are rewritten to those paths at render time.
      md.core.ruler.push("mc-repo-links", (state) => {
        // relativePath is the published path; realPath is the file in the repository.
        const real = String(state.env?.realPath ?? state.env?.path ?? "");
        const from = real ? path.relative(repo, real).split(path.sep).join("/") : String(state.env?.relativePath ?? "");
        for (const block of state.tokens) {
          for (const tok of block.children ?? []) {
            const href = tok.type === "link_open" ? tok.attrGet("href") : null;
            if (href === "./LICENSE") tok.attrSet("href", `${repoUrl}/blob/main/LICENSE`);
            const match = href ? /^([^#?:]+\.md)([#?].*)?$/.exec(href) : null;
            if (!match || match[1]!.startsWith("/")) continue;
            const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), match[1]!));
            const published = /^(README\.md|CHANGELOG\.md|docs\/.+|kernel\/.+)$/.test(target);
            if (!published) {
              // Files the site does not publish (CONTRIBUTING.md and similar) link to GitHub.
              tok.attrSet("href", `${repoUrl}/blob/main/${target}${match[2] ?? ""}`);
              continue;
            }
            const page = target
              .replace(/^README\.md$/, "index.md")
              .replace(/^docs\//, "")
              .replace(/^kernel\//, "policies/")
              .replace(/^CHANGELOG\.md$/, "changelog.md")
              .replace(/(^|\/)index\.md$/, "$1")
              .replace(/\.md$/, "");
            tok.attrSet("href", `/${page}${match[2] ?? ""}`);
          }
        }
        return true;
      });
    }
  },
  head: [["link", { rel: "icon", type: "image/svg+xml", href: `${siteBase}docs/mission-control.svg` }]],
  themeConfig: {
    siteTitle: "Mission Control",
    logo: { src: "/mission-control.svg", alt: "" },
    logoLink: siteBase,
    nav: [
      { text: "Docs", link: "/", activeMatch: "^/" },
      { text: "Demo", link: "/../demo/", target: "_self" },
      { text: "GitHub", link: repoUrl }
    ],
    sidebar: [
      ...(docsLanding ? [] : [{ items: [{ text: "Introduction", link: "/" }] }]),
      ...docsSidebar(path.join(repo, "docs")),
      policies(),
      { items: [{ text: "Changelog", link: "/changelog" }] }
    ],
    search: { provider: "local" },
    outline: { level: [2, 3], label: "On this page" },
    editLink: { pattern: `${repoUrl}/edit/main/:path`, text: "Edit this page on GitHub" },
    socialLinks: [{ icon: "github", link: repoUrl }],
    footer: { message: "MIT licence · Node 22.19.0 or newer" }
  }
});
