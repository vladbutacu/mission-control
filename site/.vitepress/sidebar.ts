import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export interface SidebarLeaf {
  text: string;
  link: string;
}
export interface SidebarGroup {
  text?: string;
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

/**
 * Sidebar for the repository's docs folder. Top-level pages come first, then
 * one group per folder. Groups and pages sort by frontmatter `order`.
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
  const groups = [...folders.entries()]
    .map(([folder, items]) => ({ folder, items: items.sort(byOrder) }))
    .sort((a, b) => (a.items[0]?.order ?? 0) - (b.items[0]?.order ?? 0) || a.folder.localeCompare(b.folder));
  return [
    ...(top.length ? [{ items: top.map((p) => ({ text: p.title, link: linkOf(p.rel) })) }] : []),
    ...groups.map((g) => ({ text: humanize(g.folder), items: g.items.map((p) => ({ text: p.title, link: linkOf(p.rel) })) }))
  ];
}
