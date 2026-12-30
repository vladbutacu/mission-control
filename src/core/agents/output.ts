/**
 * Normalize and parse agent CLI output for storage and UI display.
 * Handles codex NDJSON streams, literal \\n escapes, and planning turn headers.
 */

import { parsePiOutput } from "./pi-output.ts";
import { repairStreamedTables } from "../infra/markdown-tables.ts";
import { extractPlanBody, hasPlanMarker, unwrapPlanContent } from "../prompts/plan-markers.ts";
import { inferAgentFailureReason } from "./provider-failure.ts";
import { editOutsideJson, firstString, jsonBlockEnd, normalizeAgentReply, normalizeEscapedNewlines, structuredReply, tryJson, unwrapErrorMessage } from "./output-utils.ts";
export { normalizeEscapedNewlines } from "./output-utils.ts";

function textFromContent(content: unknown): string | undefined {
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>)["text"] === "string") {
          return (part as Record<string, unknown>)["text"] as string;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
    return text || undefined;
  }
  if (typeof content === "string") return content.trim() || undefined;
  return undefined;
}

function extractClaudeStyleMessage(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  if (record["type"] === "result" || record["type"] === "final") {
    return firstString(record, ["result", "response", "text", "content"]);
  }
  if (record["type"] === "assistant" || record["role"] === "assistant") {
    const message = record["message"] as Record<string, unknown> | undefined;
    return firstString(record, ["text", "content", "message"]) ??
      textFromContent(record["content"]) ?? textFromContent(message?.["content"]);
  }
  return undefined;
}

function extractCodexAssistantMessage(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  const type = record["type"] ?? record["event"] ?? record["kind"];

  if (type === "item.completed" && record["item"] && typeof record["item"] === "object") {
    const item = record["item"] as Record<string, unknown>;
    const itemType = item["type"] ?? item["event"] ?? item["kind"];
    if (itemType === "agent_message" || itemType === "assistant_message") {
      const text = firstString(item, ["text", "message", "content"]);
      if (text) return text;
    }
  }

  const inner = (record["msg"] as Record<string, unknown> | undefined) ?? record;
  const innerType = inner["type"] ?? inner["event"] ?? inner["kind"] ?? type;
  const isAgentMessage =
    innerType === "agent_message" ||
    innerType === "assistant_message" ||
    innerType === "message" ||
    innerType === "task_complete";
  if (!isAgentMessage) return undefined;
  const message =
    firstString(inner, ["message", "content", "text", "last_message", "result"]) ?? undefined;
  if (message) return message;
  return textFromContent(inner["content"]);
}

function looksLikeNdjsonStream(content: string): boolean {
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const events = lines.filter(line => {
    if (!line.startsWith("{")) return false;
    const event = tryJson(line) as Record<string, unknown> | null;
    const type = firstString(event, ["type", "event", "kind", "role"]);
    return !!event && (
      Boolean(extractSessionIdFromStreamEvent(event) || extractCodexAssistantMessage(event) || extractClaudeStyleMessage(event)) ||
      /^(?:(?:thread|turn|item)\.|(?:system|assistant|user|result|final|error|stream_event)$)/.test(type ?? "")
    );
  });
  return events.length >= 2 && events.length / lines.length >= 0.5;
}

function looksLikeGrokStreamingOutput(stdout: string): boolean {
  for (const event of iterGrokStreamEvents(stdout)) {
    const type = event["type"];
    if (type === "text" || type === "thought" || type === "error" || type === "end") return true;
  }
  return false;
}

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`) as string;
  } catch {
    return raw
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

/** Recover grok events when JSON.parse fails (e.g. literal newlines inside data). */
function parseBrokenGrokEvent(raw: string): Record<string, unknown> | null {
  const typeMatch = raw.match(/"type"\s*:\s*"([^"]+)"/);
  if (!typeMatch) return null;
  const type = typeMatch[1];

  const dataMatch = raw.match(/"data"\s*:\s*"([\s\S]*)"\s*\}$/);
  const dataValue = dataMatch?.[1];
  if (dataValue) {
    return { type, data: unescapeJsonString(dataValue) };
  }

  const messageMatch = raw.match(/"message"\s*:\s*"([\s\S]*)"\s*\}$/);
  const messageValue = messageMatch?.[1];
  if (messageValue) {
    return { type, message: unescapeJsonString(messageValue) };
  }

  if (type === "end") {
    const sessionId = raw.match(/"sessionId"\s*:\s*"([^"]+)"/)?.[1];
    return sessionId ? { type, sessionId } : { type };
  }

  return null;
}

/** Line-oriented grok stream parser; joins multiline JSON and regex-fallbacks broken events. */
function* iterGrokStreamEvents(stdout: string): Generator<Record<string, unknown>> {
  const lines = stdout.split(/\r?\n/);
  let pending = "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    pending = pending ? `${pending}\n${trimmed}` : trimmed;
    if (!pending.startsWith("{")) {
      pending = "";
      continue;
    }

    const event =
      (tryJson(pending) as Record<string, unknown> | null) ?? parseBrokenGrokEvent(pending);
    if (event) {
      yield event;
      pending = "";
    } else if (pending.length > 20_000) {
      pending = "";
    }
  }

  if (pending) {
    const event =
      (tryJson(pending) as Record<string, unknown> | null) ?? parseBrokenGrokEvent(pending);
    if (event) yield event;
  }
}

/** Walk stdout and yield each top-level JSON object, even when chunks lack newlines. */
function* iterJsonObjects(text: string): Generator<unknown> {
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start === -1) break;

    const end = jsonBlockEnd(text, start);
    if (end === undefined) break;
    yield tryJson(text.slice(start, end));
    index = end;
  }
}

function extractGrokStreamingChunk(
  event: unknown
): { text?: string; error?: string; sessionId?: string } | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  const type = record["type"];

  if (type === "text" && typeof record["data"] === "string") {
    return { text: record["data"] };
  }
  if (type === "error") {
    const error = firstString(record, ["message", "data", "error"]);
    return error ? { error } : undefined;
  }
  if (type === "end") {
    const sessionId = firstString(record, ["sessionId", "session_id", "thread_id", "threadId"]);
    return sessionId ? { sessionId } : undefined;
  }
  return undefined;
}

/** Repair markdown structure after token-by-token grok streaming concatenation. */
export function healStreamedMarkdown(text: string): string {
  return editOutsideJson(text, healMarkdownProse).trim();
}

function healMarkdownProse(text: string): string {
  let result = text;

  result = result.replace(/<proposed_plan(?=[#\s])/gi, "<proposed_plan>\n\n");
  result = result.replace(/<\/proposed_plan(?!>)/gi, "</proposed_plan>");

  result = result.replace(/([^\n#\s])(#{1,6}\s)/g, "$1\n\n$2");
  const headerBodyStarters =
    "No|The|Many|Existing|Run|Add|Create|Verify|After|Before|Target|Total|First|Optionally|Work|Commit|Push|Scope|Dependencies|New|Mechanical|Refactoring|Changing|Consolidating|Broad|Substring|Duplicate";
  result = result.replace(
    new RegExp(`(#{1,6}\\s+)([A-Z][a-z]+)(${headerBodyStarters})\\b`, "g"),
    "$1$2\n\n$3"
  );
  result = result.replace(/(### Step \d+)(Do|Run|Verify|Add|Create|Work|Commit|Push|Confirm)\b/g, "$1\n\n$2");
  // Require a same-line space after -/*; never treat "- |" inside table rows as a list marker.
  result = result.replace(/([^\n-*\d|])([-*] [^\s|])/g, "$1\n$2");
  result = result.replace(/([^\n\d|])(\d+\. [^\s|])/g, "$1\n$2");

  const gluedStarters =
    "Checking|Planning|The|This|Many|None|Existing|New|Run|Add|Create|Verify|After|Before|Per|Step|First|Interesting|Now|Let|Bring|Dependencies|Total|Optionally|Work|Commit|Push|Scope|Target|Success|Out";
  result = result.replace(new RegExp(`([a-z])(${gluedStarters})\\b`, "g"), "$1 $2");
  result = result.replace(/([.!?])([A-Z])/g, "$1\n\n$2");
  result = result.replace(/\n{3,}/g, "\n\n");

  return result;
}

/** Parse grok CLI streaming-json output (thought/text/end chunks) into readable text. */
export function parseGrokStreamingOutput(stdout: string, reviewer = false): ParsedAgentOutput {
  const textParts: string[] = [];
  let startOfMessage = 0;
  const errors: string[] = [];
  let sessionId: string | undefined;

  for (const event of iterGrokStreamEvents(stdout)) {
    const sid = extractSessionIdFromStreamEvent(event);
    if (sid) sessionId = sid;
    if (event["type"] === "thought" || event["type"] === "tool_use") startOfMessage = textParts.length;
    const chunk = extractGrokStreamingChunk(event);
    if (!chunk) continue;
    if (chunk.text) textParts.push(chunk.text);
    if (chunk.error) errors.push(chunk.error);
    if (chunk.sessionId) sessionId = chunk.sessionId;
  }

  const finalMessage = textParts.slice(startOfMessage).join("");
  const reply = structuredReply(finalMessage) ?? (reviewer ? finalMessage : healStreamedMarkdown(
    normalizeEscapedNewlines((textParts.join("") || errors.join("\n\n") || "").trim())
  ));
  // Errors ride the same stream as text; surface them separately so a failed
  // turn's blockedReason can carry the real reason instead of a generic exit.
  const errorReason =
    errors.length > 0 ? unwrapErrorMessage(errors.join("\n\n").trim()) : undefined;
  return {
    reply,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(errorReason !== undefined ? { errorReason } : {})
  };
}

/** Parse a newline-delimited agent JSON stream into human-readable assistant text. */
export function parseAgentStreamOutput(stdout: string): string {
  if (looksLikeGrokStreamingOutput(stdout)) {
    const parsed = parseGrokStreamingOutput(stdout);
    if (parsed.reply) return parsed.reply;
  }

  const agentTexts: string[] = [];
  let sawStructuredEvent = false;
  for (const event of iterJsonObjects(stdout)) {
    if (!event || typeof event !== "object") continue;
    sawStructuredEvent = true;
    const text = extractCodexAssistantMessage(event) ?? extractClaudeStyleMessage(event);
    if (text) agentTexts.push(text);
  }

  if (agentTexts.length) return agentTexts.join("\n\n");
  return sawStructuredEvent ? "" : stdout.trim();
}

const TURN_HEADER_RE = /^(###[^\n]+\n\n)/;

/** Clean a stored or live agent message body for display/storage. */
export function sanitizeAgentMessageBody(body: string): string {
  const headerMatch = body.match(TURN_HEADER_RE);
  const prefix = headerMatch?.[1] ?? "";
  const content = headerMatch ? body.slice(prefix.length) : body;

  if (looksLikeNdjsonStream(content) || looksLikeGrokStreamingOutput(content)) {
    return prefix + repairMessageTables(healStreamedMarkdown(normalizeEscapedNewlines(parseAgentStreamOutput(content))));
  }

  return repairMessageTables(healStreamedMarkdown(normalizeEscapedNewlines(body)));
}

function repairMessageTables(text: string): string {
  return editOutsideJson(text, prose => prose.replace(/\S(?:[\s\S]*\S)?/, repairStreamedTables));
}

function stripFinalPlanWrapper(text: string): string {
  const headerMatch = text.match(TURN_HEADER_RE);
  const prefix = headerMatch?.[1] ?? "";
  const content = headerMatch ? text.slice(prefix.length) : text;
  const planBody = extractPlanBody(content);
  if (planBody) {
    return prefix + unwrapPlanContent(planBody);
  }
  return text.replace(/^FINAL_PLAN:\s*/im, "").trim();
}

/** Prepare arbitrary markdown-bearing text for rendering. */
export function prepareTextForMarkdown(text: string): string {
  const sanitized = sanitizeAgentMessageBody(text);
  const content = hasPlanMarker(sanitized) ? stripFinalPlanWrapper(sanitized) : sanitized;
  return repairMessageTables(content);
}

export function prepareDescriptionForMarkdown(description: string): string {
  return normalizeEscapedNewlines(description);
}

export interface ParsedAgentOutput {
  reply: string;
  sessionId?: string;
  /** Human-readable failure reason extracted from a structured error event. */
  errorReason?: string;
}

/** Extract a resumable session id from a single streamed agent event. */
export function extractSessionIdFromStreamEvent(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;

  const direct = firstString(record, ["session_id", "sessionId", "thread_id", "threadId"]);
  if (direct) return direct;

  if (record["session"] && typeof record["session"] === "object") {
    const nested = firstString(record["session"], ["id", "session_id", "thread_id", "threadId"]);
    if (nested) return nested;
  }

  const msg = record["msg"];
  if (msg && typeof msg === "object") {
    const fromMsg = extractSessionIdFromStreamEvent(msg);
    if (fromMsg) return fromMsg;
  }

  const type = String(record["type"] ?? record["event"] ?? "");
  if (type === "session" || type === "session_configured" || type === "session.created" || type === "thread.started") {
    return (
      firstString(record, ["session_id", "thread_id", "id"]) ??
      firstString(record["session"], ["id", "session_id", "thread_id"])
    );
  }

  if (type === "end") {
    return firstString(record, ["sessionId", "session_id", "thread_id", "threadId"]);
  }

  return undefined;
}

/** Parse full agent stdout (all supported CLI formats). */
export function parseAgentOutput(stdout: string, agent: string, { reviewer = false } = {}): ParsedAgentOutput {
  if (agent === "pi") return parsePiOutput(stdout, reviewer);
  const direct = structuredReply(stdout);
  if (direct) return { reply: direct };
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (agent === "grok") {
    if (looksLikeGrokStreamingOutput(stdout)) {
      return parseGrokStreamingOutput(stdout, reviewer);
    }
  }

  if (agent === "grok" || agent === "claude" || agent === "opencode") {
    let sessionId: string | undefined;
    let resultReply: string | undefined;
    const assistantTexts: string[] = [];
    let lastMessageId: string | undefined;
    let sawStructuredEvent = false;
    for (const line of lines) {
      const event = tryJson(line);
      if (!event || typeof event !== "object") continue;
      sawStructuredEvent = true;
      const record = event as Record<string, unknown>;
      const sid = extractSessionIdFromStreamEvent(event);
      if (sid) sessionId = sid;
      if (agent === "opencode" && record["type"] === "text") {
        const part = record["part"];
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          const messageId = firstString(part as Record<string, unknown>, ["messageID"]);
          if (reviewer && assistantTexts.length && (!messageId || !lastMessageId)) {
            return { reply: "", errorReason: "OpenCode review text is missing message IDs." };
          }
          if (reviewer && messageId && messageId === lastMessageId) {
            assistantTexts[assistantTexts.length - 1] += part.text;
          } else {
            assistantTexts.push(part.text);
          }
          lastMessageId = messageId;
        }
      } else if (record["type"] === "result" || record["type"] === "final") {
        resultReply =
          firstString(record, ["result", "response", "text", "content"]) ?? resultReply;
      } else {
        const text = extractClaudeStyleMessage(event);
        if (text && assistantTexts[assistantTexts.length - 1] !== text) assistantTexts.push(text);
      }
    }
    const assistantReply = reviewer ? assistantTexts.at(-1) : assistantTexts.join("\n\n");
    const fallbackReply = sawStructuredEvent ? "" : stdout.trim();
    const replyText = resultReply ?? (assistantReply || fallbackReply);
    const reply = structuredReply(resultReply ?? assistantTexts.at(-1)) ?? normalizeAgentReply(replyText, reviewer);
    const errorReason = inferAgentFailureReason(stdout, "", agent);
    return {
      reply,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(errorReason !== undefined ? { errorReason } : {})
    };
  }

  let sessionId: string | undefined;
  const codexTexts: string[] = [];
  let sawStructuredEvent = false;
  // turn.failed is the terminal failure and always wins; the top-level
  // type:error that precedes it is a fallback. item.completed/item.type=error
  // entries (e.g. "Under-development features enabled") are non-fatal warnings
  // and must not become the blockedReason.
  let terminalError: string | undefined;
  let topLevelError: string | undefined;
  for (const line of lines) {
    const event = tryJson(line);
    if (!event || typeof event !== "object") continue;
    sawStructuredEvent = true;
    const record = event as Record<string, unknown>;
    const sid = extractSessionIdFromStreamEvent(event);
    if (sid) sessionId = sid;
    if (record["type"] === "turn.failed") {
      const err = record["error"];
      const msg =
        (err && typeof err === "object"
          ? firstString(err as Record<string, unknown>, ["message"])
          : undefined) ?? firstString(record, ["message"]);
      if (msg) terminalError = msg;
    } else if (record["type"] === "error") {
      const msg = firstString(record, ["message"]);
      if (msg) topLevelError = msg;
    }
    const candidate = extractCodexAssistantMessage(event);
    if (candidate && codexTexts[codexTexts.length - 1] !== candidate) codexTexts.push(candidate);
  }
  const errorReason = terminalError ?? topLevelError;
  const reply = (reviewer ? codexTexts.at(-1) : codexTexts.join("\n\n")) || (sawStructuredEvent ? "" : stdout.trim());
  return {
    reply: structuredReply(codexTexts.at(-1)) ?? normalizeAgentReply(reply, reviewer),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(errorReason !== undefined ? { errorReason: unwrapErrorMessage(errorReason) } : {})
  };
}
