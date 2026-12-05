import { unwrapPlanContent } from "@harness/core/prompts/plan-markers.ts";

export interface PlanParts {
  /** Plan text without its code fence, <proposed_plan> tags and the title line shown above it. */
  body: string;
  title: string | null;
  summary: string | null;
  changes: string[];
}

const SUMMARY_HEADING = /summary|overview|goal|context|problem|objective/i;
const CHANGES_HEADING = /changes|implementation|steps|approach|work|tasks/i;
const NOT_CHANGES_HEADING = /out of scope|non-goal|risk|test|verif|reference|acceptance|question|open/i;
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$/;
const MAX_CHANGES = 4;

interface Section {
  heading: string;
  level: number;
  lines: string[];
}

function plain(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max / 2))}…`;
}

function sections(body: string): Section[] {
  const out: Section[] = [{ heading: "", level: 0, lines: [] }];
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const heading = fenced ? null : line.match(/^(#{1,6})\s+(.*\S)\s*$/);
    if (heading) out.push({ heading: plain(heading[2] ?? ""), level: heading[1]?.length ?? 1, lines: [] });
    else out.at(-1)?.lines.push(line);
  }
  return out;
}

function listItems(lines: string[]): string[] {
  return lines.flatMap((line) => {
    if (/^\s{2,}/.test(line) && !/^\s{0,3}(?:[-*•]|\d+[.)])\s/.test(line)) return [];
    const item = line.match(LIST_ITEM)?.[1];
    return item ? [plain(item)] : [];
  });
}

function firstParagraph(lines: string[]): string | null {
  const paragraph: string[] = [];
  for (const line of lines) {
    if (!line.trim()) {
      if (paragraph.length) break;
      continue;
    }
    if (LIST_ITEM.test(line) || /^\s*```/.test(line) || /^references?:/i.test(line.trim())) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(line.trim());
  }
  const text = plain(paragraph.join(" "));
  return text || null;
}

/** Title, a one-line summary and a short Changes list, taken from the plan's own headings and lists. */
export function planParts(content: string): PlanParts {
  const unwrapped = unwrapPlanContent(content);
  const all = sections(unwrapped);
  const named = all.filter((section) => section.heading);
  const title = named.find((section) => section.level === 1)?.heading ?? null;

  const summarySection = named.find((section) => SUMMARY_HEADING.test(section.heading));
  const summaryText = (summarySection && firstParagraph(summarySection.lines)) ??
    firstParagraph(all[0]?.lines ?? []) ??
    named.map((section) => firstParagraph(section.lines)).find(Boolean) ?? null;
  const summary = summaryText ? clip(summaryText.split(/(?<=[.!?])\s/)[0] ?? summaryText, 220) : null;

  const withList = named.filter((section) => listItems(section.lines).length > 0);
  const changesSection = withList.find((section) => CHANGES_HEADING.test(section.heading) && !NOT_CHANGES_HEADING.test(section.heading)) ??
    withList.find((section) => !NOT_CHANGES_HEADING.test(section.heading) && !SUMMARY_HEADING.test(section.heading)) ??
    (listItems(all[0]?.lines ?? []).length ? all[0] : undefined) ??
    withList[0];
  const changes = (changesSection ? listItems(changesSection.lines) : [])
    .filter((item) => !/^references?:/i.test(item))
    .slice(0, MAX_CHANGES)
    .map((item) => clip(item, 110));

  const body = title ? unwrapped.replace(/^\s*#\s+.*\n?/m, "").trim() : unwrapped;
  return { body, title, summary, changes };
}
