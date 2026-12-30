export function tryJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function firstString(obj: unknown, keys: string[]): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const record = obj as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

/** Find the end of a balanced JSON object or array before validating its syntax. */
export function jsonBlockEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  for (let cursor = start; cursor < text.length; cursor++) {
    const character = text[cursor];
    if (inString) {
      if (character === "\\") cursor++;
      else if (character === '"') inString = false;
      else if (character === "\n" || character === "\r") return undefined;
    } else if (character === '"') {
      inString = true;
    } else if (character === "{" || character === "[") {
      depth++;
    } else if ((character === "}" || character === "]") && --depth === 0) {
      return cursor + 1;
    }
  }
}

/** Apply display repairs to prose while preserving valid JSON verbatim. */
export function editOutsideJson(text: string, edit: (prose: string) => string): string {
  return mapJsonAndProse(text, edit, json => json);
}

export function maskJsonBlocks(text: string): string {
  return mapJsonAndProse(text, prose => prose, json => "x".repeat(json.length));
}

function mapJsonAndProse(
  text: string,
  editProse: (prose: string) => string,
  editJson: (json: string) => string
): string {
  const starts = /\{(?=\s*["}])|\[(?=\s*(?:["{[\]\d-]|true\b|false\b|null\b))/g;
  const parts: string[] = [];
  let offset = 0;
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const end = jsonBlockEnd(text, match.index);
    if (end === undefined) continue;
    const block = text.slice(match.index, end);
    if (!tryJson(block)) continue;
    parts.push(editProse(text.slice(offset, match.index)), editJson(block));
    offset = starts.lastIndex = end;
  }
  parts.push(editProse(text.slice(offset)));
  return parts.join("");
}

/**
 * Codex (and some upstream APIs) double-encode the failure as a JSON string
 * inside the message field. Unwrap one level so blockedReason shows human text.
 */
export function unwrapErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed;
  const parsed = tryJson(trimmed);
  if (!parsed || typeof parsed !== "object") return trimmed;
  const record = parsed as Record<string, unknown>;
  const direct = firstString(record, ["message"]);
  if (direct) return direct;
  const err = record["error"];
  if (err && typeof err === "object") {
    const inner = firstString(err as Record<string, unknown>, ["message"]);
    if (inner) return inner;
  }
  if (typeof err === "string") return err;
  return trimmed;
}

/** Convert literal \n / \t sequences from leaked JSON strings into whitespace. */
export function normalizeEscapedNewlines(text: string): string {
  if (!text.includes("\\n")) return text;
  return editOutsideJson(text, prose => {
    if ((prose.match(/\\n/g) ?? []).length < 2) return prose;
    return prose.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
  });
}

/** Only an entire assistant message can authorize a workflow outcome. */
export function structuredReply(message: string | undefined): string | undefined {
  const raw = message?.trim();
  if (!raw) return;
  const json = raw.match(/^```json\s*([\s\S]*?)```$/i)?.[1] ?? raw;
  if (!json.startsWith("{")) return;
  const value = tryJson(json) as Record<string, unknown> | null;
  const review = (value?.["decision"] === "approve" || value?.["decision"] === "request_changes") &&
    typeof value["summary"] === "string" && Array.isArray(value["comments"]);
  return typeof value?.["outcome"] === "string" || review ? json : undefined;
}

export function normalizeAgentReply(reply: string, reviewer = false): string {
  const trimmed = reply.trim();
  if (reviewer) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return trimmed;
  } catch {
    // Plain assistant text can still contain escaped newlines from streamed output.
  }
  return normalizeEscapedNewlines(trimmed);
}
