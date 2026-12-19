export const maxOutputTokens = 1536;

type Context = { now: string; observations: { revision: string; text: string; at: string }[] };
type Citation = { revision: string; quote: string };
type Decision = {
  error?: string;
  nextReviewAt?: string;
  proposal?: {
    action: string;
    channel: "inbox" | "visible";
    evidence: Citation[];
    fields: Record<string, never>;
  };
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function only(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function parse(text: string): unknown {
  let members = 0;
  const parsed: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (record(value)) members += Object.keys(value).length;
    return value;
  });
  // Count members before JSON.parse collapsed any repeated or escaped keys.
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) {
    if (token[0] === ":") members--;
  }
  if (members !== 0) throw Error("Duplicate member");
  return parsed;
}

function citations(items: unknown, view: Context): Citation[] | undefined {
  if (!Array.isArray(items) || !items.length || items.length > view.observations.length) return;
  const evidence: Citation[] = [];
  for (const id of items) {
    const source = view.observations.find((_, i) => id === "r" + (i + 1));
    if (!source || evidence.some(e => e.revision === source.revision)) return;
    evidence.push({ revision: source.revision, quote: source.text });
  }
  if (evidence.some(e => e.revision === view.observations.at(-1)?.revision)) return evidence;
}

function decision(value: unknown, view: Context, quiet: boolean): Decision {
  if (!record(value)) return { error: "schema" };
  if (value["abstain"] === true && only(value, "abstain", "nextReviewAt")) {
    const next = value["nextReviewAt"];
    if (next === undefined) return {};
    if (typeof next !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(next) ||
        !(Date.parse(next) > Date.parse(view.now)) ||
        new Date(next).toISOString() !== next.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) return { error: "review" };
    return { nextReviewAt: next };
  }
  const p = value["proposal"];
  if (!only(value, "proposal") || !record(p) || !only(p, "action", "channel", "evidence")) return { error: "schema" };
  const { action, channel } = p;
  if (typeof action !== "string" || !action.trim()) return { error: "action" };
  if (channel !== "inbox" && (channel !== "visible" || quiet)) return { error: "channel" };
  const evidence = citations(p["evidence"], view);
  if (!evidence) return { error: "evidence" };
  return { proposal: { action, channel, evidence, fields: {} } };
}

function empty(value: unknown) {
  return value == null || (Array.isArray(value) && value.length === 0);
}

function reasoningParts(value: unknown, type: string) {
  return value == null || (Array.isArray(value) && value.every(part =>
    record(part) && only(part, "type", "text") && part["type"] === type && typeof part["text"] === "string"));
}

function outputText(output: unknown): { text: string } | { error: string } {
  if (!Array.isArray(output) || !output.length || output.length > 2) return { error: "output" };
  for (const item of output) {
    if (!record(item) || item["tool_calls"] != null || item["function_call"] != null ||
        (item["type"] !== "reasoning" && item["type"] !== "message")) return { error: "tool" };
  }
  if (output.length === 2) {
    const reasoning = output[0];
    if (!record(reasoning) || reasoning["type"] !== "reasoning" ||
        !only(reasoning, "type", "id", "status", "summary", "content", "encrypted_content") ||
        !reasoningParts(reasoning["content"], "reasoning_text") || !reasoningParts(reasoning["summary"], "summary_text") ||
        (reasoning["status"] != null && reasoning["status"] !== "completed")) return { error: "reasoning" };
  }
  const message: unknown = output.at(-1);
  if (!record(message) || message["type"] !== "message" || message["role"] !== "assistant" ||
      message["status"] !== "completed") return { error: "message" };
  if (message["refusal"] != null) return { error: "refusal" };
  if (message["phase"] != null && message["phase"] !== "final_answer") return { error: "message" };
  if (!only(message, "type", "id", "role", "status", "content", "phase")) return { error: "message" };
  const content = message["content"];
  if (!Array.isArray(content) || content.length !== 1 || !record(content[0])) return { error: "content" };
  const part = content[0];
  if (part["type"] === "refusal") return { error: "refusal" };
  if (part["type"] !== "output_text" || typeof part["text"] !== "string" ||
      !only(part, "type", "text", "annotations", "logprobs") || !empty(part["annotations"]) ||
      !empty(part["logprobs"])) return { error: "content" };
  return { text: part["text"] };
}

export function decode(text: string, view: Context, quiet: boolean) {
  let usage = {};
  try {
    const data = parse(text);
    if (!record(data) || data["object"] !== "response" || data["model"] !== "qwen4-pi") return { error: "envelope" };
    if (!record(data["usage"])) return { error: "usage" };
    const { input_tokens: input, output_tokens: output, total_tokens: total, output_tokens_details: details } = data["usage"];
    const reasoning = record(details) ? details["reasoning_tokens"] : undefined;
    if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 1 ||
        typeof output !== "number" || !Number.isSafeInteger(output) || output < 1 ||
        typeof reasoning !== "number" || !Number.isSafeInteger(reasoning) || reasoning < 0 || reasoning > output ||
        total !== input + output || total > 102400) return { error: "usage" };
    usage = { inputTokens: input, outputTokens: output, reasoningTokens: reasoning };
    if (data["status"] !== "completed" || data["error"] != null || data["incomplete_details"] != null ||
        data["store"] !== false || data["previous_response_id"] != null || data["conversation"] != null ||
        data["conversation_id"] != null ||
        data["choices"] != null || data["output_text"] != null || data["refusal"] != null) return { ...usage, error: "envelope" };
    if (!empty(data["tools"]) || (data["tool_choice"] != null && data["tool_choice"] !== "none") ||
        data["tool_calls"] != null || data["function_call"] != null) return { ...usage, error: "tool" };
    if (output > maxOutputTokens || output <= reasoning || output - reasoning > 256) return { ...usage, error: "budget" };
    const answer = outputText(data["output"]);
    if ("error" in answer) return { ...usage, ...answer };
    return { ...usage, ...decision(parse(answer.text), view, quiet) };
  } catch {
    return { ...usage, error: "malformed" };
  }
}
