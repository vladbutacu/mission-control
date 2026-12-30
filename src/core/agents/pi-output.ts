import type { ParsedAgentOutput } from "./output.ts";
import { firstString, normalizeAgentReply, structuredReply, tryJson } from "./output-utils.ts";

export function parsePiOutput(stdout: string, reviewer = false): ParsedAgentOutput {
  let sessionId: string | undefined;
  let final: Record<string, unknown> | undefined;
  let ended = false;
  let settled = false;
  for (const line of stdout.split(/\r?\n/)) {
    const event = tryJson(line) as Record<string, unknown> | null;
    if (!event) continue;
    switch (event["type"]) {
      case "session":
        sessionId = firstString(event, ["id"]);
        break;
      case "agent_start":
      case "message_start":
        final = undefined;
        ended = settled = false;
        break;
      case "message_end": {
        const message = event["message"] as Record<string, unknown> | undefined;
        final = message?.["role"] === "assistant" ? message : undefined;
        ended = settled = false;
        break;
      }
      case "agent_end":
        ended = event["willRetry"] !== true;
        break;
      case "agent_settled":
        if (event["aborted"] === true) return { reply: "", errorReason: "Pi response aborted." };
        settled = ended && event["aborted"] === false;
        break;
      case "auto_retry_start":
        ended = settled = false;
        break;
      case "error":
        return { reply: "", errorReason: firstString(event, ["message", "error"]) ?? "Pi failed." };
    }
  }
  const reason = firstString(final, ["stopReason"]);
  if (!settled || reason !== "stop") {
    const detail = reason && reason !== "stop" ? reason : "incomplete";
    return { reply: "", errorReason: firstString(final, ["errorMessage"]) ?? "Pi response " + detail };
  }
  const content = final?.["content"];
  const text = Array.isArray(content)
    ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n")
    : "";
  if (!text.trim()) return { reply: "", errorReason: "Pi returned no assistant text." };
  return { reply: structuredReply(text) ?? normalizeAgentReply(text, reviewer), ...(sessionId ? { sessionId } : {}) };
}
