import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export interface SidebarLeaf {
  text: string;
  link: string;
}
export interface SidebarGroup {
  text?: string;
  /** The folder's index page, when it has one. */
  link?: string;
  items: SidebarLeaf[];
}

interface Page {
  rel: string; // path inside docs/, e.g. "guides/install.md"
  title: string;
  order: number;
}

function frontmatter(source: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!match) return {};
  try {
    const data: unknown = parse(match[1] ?? "");
    return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Title: frontmatter `title`, else the first `# ` heading, else the fallback. */
export function pageTitle(source: string, fallback: string): string {
  const fm = frontmatter(source)["title"];
  if (typeof fm === "string" && fm.trim()) return fm.trim();
  const h1 = /^# (.+)$/m.exec(source.replace(/^---\r?\n[\s\S]*?\r?\n---/, ""));
  return (h1?.[1] ?? fallback).replace(/`/g, "");
}

function walk(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : entry.name.endsWith(".md")
        ? [`${prefix}${entry.name}`]
        : []
  );
}

function readPages(docsDir: string): Page[] {
  return walk(docsDir).map((rel) => {
    const source = readFileSync(path.join(docsDir, rel), "utf8");
    const order = frontmatter(source)["order"];
    return {
      rel,
      title: pageTitle(source, path.basename(rel, ".md")),
      order: typeof order === "number" ? order : Number.MAX_SAFE_INTEGER
    };
  });
}

const byOrder = (a: Page, b: Page) => a.order - b.order || a.title.localeCompare(b.title);
const linkOf = (rel: string) => `/${rel.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "")}`;
const humanize = (folder: string) => folder.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Reading order of the section folders. Other folders follow, A to Z. */
const FOLDER_ORDER = ["getting-started", "guides", "reference", "decisions", "specs"];

/**
 * Sidebar for the repository's docs folder. Top-level pages come first, then
 * one group per folder. Pages sort by frontmatter `order`. A folder's `index.md`
 * gives the group its title and link instead of appearing as an item.
 * The title is the frontmatter `title`, falling back to the first H1.
 */
export function docsSidebar(docsDir: string): SidebarGroup[] {
  if (!existsSync(docsDir)) return [];
  const pages = readPages(docsDir);
  const top = pages.filter((p) => !p.rel.includes("/")).sort(byOrder);
  const folders = new Map<string, Page[]>();
  for (const page of pages.filter((p) => p.rel.includes("/"))) {
    const folder = page.rel.split("/")[0]!;
    folders.set(folder, [...(folders.get(folder) ?? []), page]);
  }
  const rank = (folder: string) => {
    const known = FOLDER_ORDER.indexOf(folder);
    return known === -1 ? FOLDER_ORDER.length : known;
  };
  const groups = [...folders.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([folder, all]): SidebarGroup => {
      const index = all.find((p) => p.rel === `${folder}/index.md`);
      const items = all.filter((p) => p !== index).sort(byOrder).map((p) => ({ text: p.title, link: linkOf(p.rel) }));
      return { text: index?.title ?? humanize(folder), ...(index ? { link: linkOf(index.rel) } : {}), items };
    });
  return [...(top.length ? [{ items: top.map((p) => ({ text: p.title, link: linkOf(p.rel) })) }] : []), ...groups];
}
