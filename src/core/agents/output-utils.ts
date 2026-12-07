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
  const literalCount = (text.match(/\\n/g) ?? []).length;
  if (literalCount < 2) return text;
  return text.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

/** Only an entire assistant message can authorize a workflow outcome. */
export function structuredReply(message: string | undefined): string | undefined {
  const raw = message?.trim();
  if (!raw) return;
  const json = raw.match(/^```json\s*([\s\S]*?)```$/i)?.[1] ?? raw;
  if (!json.startsWith("{")) return;
  const value = tryJson(json) as Record<string, unknown> | null;
  return typeof value?.["outcome"] === "string" ? json : undefined;
}

export function normalizeAgentReply(reply: string): string {
  const trimmed = reply.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return trimmed;
  } catch {
    // Plain assistant text can still contain escaped newlines from streamed output.
  }
  return normalizeEscapedNewlines(trimmed);
}
