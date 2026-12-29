import type { ReadTool } from "./inference.ts";

type Passage = {
  source: { title: string; webViewLink: string; revisionId?: string; modifiedTime: string };
  text: string;
};

function isPassage(value: object): value is Passage {
  if (!("text" in value) || typeof value.text !== "string" || !value.text.trim() || !("source" in value) ||
      !value.source || typeof value.source !== "object") return false;
  const source = value.source;
  return "title" in source && typeof source.title === "string" &&
    "webViewLink" in source && typeof source.webViewLink === "string" &&
    /^https:\/\/(docs|drive)\.google\.com\//u.test(source.webViewLink) &&
    "modifiedTime" in source && typeof source.modifiedTime === "string" &&
    (!("revisionId" in source) || typeof source.revisionId === "string");
}

function excerpt(text: string, answer: string) {
  const words = new Set(answer.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
  let best = "";
  let score = -1;
  for (const line of text.split(/\n+/u)) {
    for (const part of line.match(/.{1,300}/gu) ?? []) {
      const hits = new Set(part.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
      const count = [...hits].filter(word => words.has(word)).length;
      if (count > score) { best = part; score = count; }
    }
  }
  return best.trim();
}

export function driveAnswer(readers: ReadTool[]) {
  let passage: Passage | undefined;
  let unavailable = "";
  return {
    tools: readers.map(reader => ({ ...reader, async execute(args: unknown, signal: AbortSignal) {
      unavailable = "The selected document is unavailable.";
      const result = await reader.execute(args, signal);
      if (result && typeof result === "object" && "state" in result) {
        if (result.state === "complete" && isPassage(result)) passage = result;
        if (result.state === "partial") unavailable = "Only part of this document could be read.";
        if (result.state === "unsupported") unavailable = "This document format is unsupported.";
      }
      return result;
    } })),
    cite(answer: string) {
      if (!passage) return unavailable || answer;
      const { source, text } = passage;
      const quote = excerpt(text, answer);
      return [answer, source.title + " · " + (source.revisionId ?? source.modifiedTime),
        source.webViewLink, quote && "“" + quote + "”"].filter(Boolean).join("\n\n");
    },
  };
}
