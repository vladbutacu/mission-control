/**
 * Detect provider quota, billing, and rate-limit failures from agent CLI output.
 * Shared by usage exhaustion tracking, blockedReason enrichment, and UI hints.
 */

export type ProviderFailureReason =
  | "credits-exhausted"
  | "rate-limited"
  | "authentication-failed"
  | "missing-executable"
  | "execution-mode-unsupported";

export interface ProviderFailureClassification {
  reason: ProviderFailureReason;
  resetAt?: string;
}

const QUOTA_CODES = new Set(["insufficient_quota", "usage_limit_exceeded", "credits_exhausted", "payment_required", "billing_error"]);
const RATE_LIMIT_CODES = new Set(["rate_limit", "rate_limit_exceeded", "too_many_requests"]);
const AUTH_CODES = new Set(["authentication_error", "invalid_api_key", "invalid_authentication", "token_expired"]);
const QUOTA_TEXT = /\b(?:out of|no|insufficient) (?:usage )?credits?\b|\bcredits? (?:are )?(?:exhausted|depleted|used up)\b|\bquota (?:has been )?(?:exceeded|exhausted|depleted)\b|\busage limit (?:has been )?(?:reached|exceeded)\b|\b(?:HTTP\s*402|status 402|returned 402)\b(?!\s+items?\b)/i;
const RATE_LIMIT_TEXT = /\b(?:rate[- ]limit(?:ed|ing)?|too many requests)\b|\b(?:HTTP\s*429|status 429|returned 429)\b(?!\s+items?\b)/i;
const AUTH_TEXT = /\b(?:HTTP\s*401|status 401|returned 401|401\s+unauthorized|invalid API key|authentication failed|expired (?:API )?token|token expired)\b(?!\s+items?\b)/i;

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function structuredCode(record: Record<string, unknown>): string | undefined {
  const error = record["error"] && typeof record["error"] === "object"
    ? record["error"] as Record<string, unknown>
    : undefined;
  const code = record["code"] ?? record["error_code"] ?? error?.["code"] ?? error?.["type"];
  return typeof code === "string" ? code.toLowerCase() : undefined;
}

function structuredStatus(record: Record<string, unknown>): number | undefined {
  const error = record["error"] && typeof record["error"] === "object"
    ? record["error"] as Record<string, unknown>
    : undefined;
  const status = record["status"] ?? record["status_code"] ?? record["api_error_status"] ??
    record["error_status"] ?? error?.["status"] ?? error?.["status_code"];
  return typeof status === "number" ? status : undefined;
}

function structuredResetAt(record: Record<string, unknown>): string | undefined {
  const error = record["error"] && typeof record["error"] === "object"
    ? record["error"] as Record<string, unknown>
    : undefined;
  const value = record["resetAt"] ?? record["reset_at"] ?? record["resets_at"] ?? error?.["resetAt"] ?? error?.["reset_at"];
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return undefined;
}

function classifyStructured(record: Record<string, unknown>): ProviderFailureClassification | undefined {
  if (!(["error", "turn.failed", "system", "result", "final"].includes(String(record["type"])))) return undefined;
  const code = structuredCode(record);
  const status = structuredStatus(record);
  const resetAt = structuredResetAt(record);
  if ((code && QUOTA_CODES.has(code)) || status === 402) return { reason: "credits-exhausted", ...(resetAt ? { resetAt } : {}) };
  if ((code && RATE_LIMIT_CODES.has(code)) || status === 429) return { reason: "rate-limited", ...(resetAt ? { resetAt } : {}) };
  if ((code && AUTH_CODES.has(code)) || status === 401) return { reason: "authentication-failed", ...(resetAt ? { resetAt } : {}) };
  const message = typeof record["message"] === "string" ? record["message"] :
    record["error"] && typeof record["error"] === "object" && typeof (record["error"] as Record<string, unknown>)["message"] === "string"
      ? (record["error"] as Record<string, unknown>)["message"] as string
      : "";
  return classifyText(message);
}

function classifyText(text: string): ProviderFailureClassification | undefined {
  if (QUOTA_TEXT.test(text)) return { reason: "credits-exhausted" };
  if (RATE_LIMIT_TEXT.test(text)) return { reason: "rate-limited" };
  if (AUTH_TEXT.test(text)) return { reason: "authentication-failed" };
  if (/\b(?:ENOENT|command not found|executable not found|could not find executable)\b/i.test(text)) {
    return { reason: "missing-executable" };
  }
  if (/\b(?:read[- ]only execution (?:mode )?(?:is )?not supported|execution mode unsupported|cannot enforce read[- ]only)\b/i.test(text)) {
    return { reason: "execution-mode-unsupported" };
  }
  return undefined;
}

/** Classify unambiguous provider evidence without treating incidental words as failures. */
export function classifyProviderFailure(text: string): ProviderFailureClassification | undefined {
  for (const line of text.split(/\r?\n/)) {
    const record = parseRecord(line.trim());
    if (!record) continue;
    const structured = classifyStructured(record);
    if (structured) return structured;
  }
  return classifyText(text);
}

/** Compatibility predicate for callers that only need to know about capacity limits. */
export function matchesProviderLimit(text: string): boolean {
  const reason = classifyProviderFailure(text)?.reason;
  return reason === "credits-exhausted" || reason === "rate-limited";
}

function tryJson(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function unwrapErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed;
  const parsed = tryJson(trimmed);
  if (!parsed) return trimmed;
  const direct = firstString(parsed, ["message", "result", "error"]);
  if (direct) return direct;
  const err = parsed["error"];
  if (err && typeof err === "object") {
    const inner = firstString(err as Record<string, unknown>, ["message"]);
    if (inner) return inner;
  }
  if (typeof err === "string" && err.trim()) return err.trim();
  return trimmed;
}

function extractClaudeResultError(record: Record<string, unknown>): string | undefined {
  if (record["is_error"] !== true) return undefined;

  const errors = record["errors"];
  if (Array.isArray(errors)) {
    const parts = errors
      .map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (entry && typeof entry === "object") {
          return firstString(entry as Record<string, unknown>, ["message", "error"]);
        }
        return undefined;
      })
      .filter((value): value is string => Boolean(value));
    if (parts.length > 0) return parts.join("; ");
  }

  const fromFields =
    firstString(record, ["result", "error", "message"]) ??
    (typeof record["error"] === "string" ? record["error"].trim() : undefined);
  if (fromFields) return unwrapErrorMessage(fromFields);

  const subtype = record["subtype"];
  if (typeof subtype === "string" && !["success", "completion"].includes(subtype)) {
    return subtype.replace(/_/g, " ");
  }

  const status = record["api_error_status"];
  if (typeof status === "number") return `API error (HTTP ${status})`;
  return "Agent reported an error";
}

function extractStructuredError(record: Record<string, unknown>, agent: string): string | undefined {
  const type = String(record["type"] ?? "");

  if (type === "turn.failed") {
    const err = record["error"];
    const msg =
      (err && typeof err === "object"
        ? firstString(err as Record<string, unknown>, ["message"])
        : undefined) ?? firstString(record, ["message"]);
    if (msg) return msg;
  }

  if (type === "error") {
    return firstString(record, ["message", "error", "data"]);
  }

  if (agent === "claude" || agent === "opencode") {
    if (type === "system" && record["subtype"] === "api_retry" && typeof record["error_status"] === "number") {
      return `Claude API retry (HTTP ${record["error_status"]}).`;
    }
    if (type === "result" || type === "final") {
      return extractClaudeResultError(record);
    }
  }

  return undefined;
}

/**
 * Best-effort extraction when parseAgentOutput did not surface errorReason.
 * Scans structured NDJSON first, then raw lines that look like provider limits.
 */
export function inferAgentFailureReason(stdout: string, stderr: string, agent: string): string | undefined {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return undefined;

  let terminalError: string | undefined;
  let topLevelError: string | undefined;

  for (const line of combined.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const record = tryJson(trimmed);
    if (!record) continue;

    const type = String(record["type"] ?? "");
    const structured = extractStructuredError(record, agent);
    if (!structured) continue;

    if (type === "result" || type === "final" || type === "turn.failed") {
      terminalError = structured;
    } else {
      topLevelError = structured;
    }
  }

  const structured = terminalError ?? topLevelError;
  if (structured) return unwrapErrorMessage(structured);

  for (const line of combined.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("{")) continue;
    if (matchesProviderLimit(trimmed)) return trimmed.slice(0, 500);
  }

  return undefined;
}
