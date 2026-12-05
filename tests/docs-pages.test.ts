import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOCS_ROOT = path.join(REPO_ROOT, "docs");

function listMarkdown(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return listMarkdown(full);
    return name.endsWith(".md") ? [full] : [];
  });
}

interface Page {
  file: string;
  meta: Record<string, unknown>;
  body: string;
}

function readPage(file: string): Page {
  const raw = readFileSync(file, "utf8");
  const match = /^---\n([\s\S]*?)\n---\n/.exec(raw);
  if (!match) return { file, meta: {}, body: raw };
  const meta = parse(match[1] ?? "") as Record<string, unknown> | null;
  return { file, meta: meta ?? {}, body: raw.slice(match[0].length) };
}

/** Lines outside fenced code blocks, with their 1-based line numbers. */
function proseLines(body: string): Array<{ text: string; line: number }> {
  const lines: Array<{ text: string; line: number }> = [];
  let fence: string | null = null;
  body.split("\n").forEach((text, index) => {
    const marker = /^(`{3,})/.exec(text)?.[1];
    if (marker) {
      fence = fence === null ? marker : text.trim() === fence ? null : fence;
      return;
    }
    if (fence === null) lines.push({ text, line: index + 1 });
  });
  return lines;
}

/** GitHub-style heading slug, which VitePress also produces for plain ASCII headings. */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/[^\p{L}\p{N} -]/gu, "")
    .trim()
    .replace(/ /g, "-");
}

function headingsOf(body: string): string[] {
  return proseLines(body)
    .map(({ text }) => /^#{1,6}\s+(.+?)\s*$/.exec(text)?.[1])
    .filter((heading): heading is string => heading !== undefined)
    .map(slug);
}

const pages = listMarkdown(DOCS_ROOT).map(readPage);
const rel = (file: string) => path.relative(REPO_ROOT, file);

describe("docs pages", () => {
  it("finds the docs", () => {
    expect(pages.length).toBeGreaterThan(0);
  });

  it.each(pages.map((page) => [rel(page.file), page] as const))("%s has frontmatter", (_name, page) => {
    expect(typeof page.meta["title"], "title").toBe("string");
    expect(typeof page.meta["description"], "description").toBe("string");
    expect(String(page.meta["description"]).trim().length, "description").toBeGreaterThan(0);
    expect(Number.isInteger(page.meta["order"]), "order is an integer").toBe(true);
    if (rel(page.file).startsWith(path.join("docs", "decisions")) && !page.file.endsWith("index.md")) {
      expect(page.meta["status"], "status").toMatch(/^(proposed|accepted|superseded|rejected)$/);
      expect(String(page.meta["date"]), "date").toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it.each(pages.map((page) => [rel(page.file), page] as const))("%s has one standard shape", (_name, page) => {
    const prose = proseLines(page.body);
    const headings = prose.flatMap(({ text }) => {
      const match = /^(#{1,6})\s+(.+?)\s*$/.exec(text);
      return match ? [{ level: match[1]!.length, text: match[2]! }] : [];
    });
    const h1 = headings.filter((heading) => heading.level === 1);
    expect(h1.length, "exactly one H1").toBe(1);
    expect(h1[0]?.text, "H1 equals title").toBe(page.meta["title"]);
    expect(headings[0]?.level, "H1 comes first").toBe(1);
    headings.forEach((heading, index) => {
      const previous = headings[index - 1]?.level ?? 0;
      expect(heading.level, `heading "${heading.text}" skips a level`).toBeLessThanOrEqual(previous + 1);
    });
    for (const [lineIndex, text] of page.body.split("\n").entries()) {
      const open = /^(`{3,})(.*)$/.exec(text);
      if (!open) continue;
      // Opening fences alternate with closing ones, so only check lines that open a block.
      const before = page.body.split("\n").slice(0, lineIndex).filter((l) => /^`{3,}/.test(l)).length;
      if (before % 2 === 0) expect(open[2]?.trim(), `code fence at body line ${lineIndex + 1} needs a language`).not.toBe("");
    }
  });

  it.each(pages.map((page) => [rel(page.file), page] as const))("%s has links that resolve", (_name, page) => {
    for (const { text, line } of proseLines(page.body)) {
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const target = match[1]!;
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const [filePart = "", anchor] = target.split("#");
        const resolved = filePart === "" ? page.file : path.resolve(path.dirname(page.file), filePart);
        expect(existsSync(resolved), `${rel(page.file)}:${line} links to missing ${target}`).toBe(true);
        if (anchor && resolved.endsWith(".md")) {
          expect(headingsOf(readPage(resolved).body), `${rel(page.file)}:${line} has no heading for #${anchor}`).toContain(anchor);
        }
      }
    }
  });
});
