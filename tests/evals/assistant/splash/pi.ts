import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const model = "qwen4-pi";
const fingerprint = "0d92dbc860bc375a8a741dfa0085a7ad7efa4d980fbbd695ede38c723872ce72";
export const piBody = JSON.stringify({
  model, stream: false, max_tokens: 256, temperature: 0,
  messages: [{ role: "user", content: 'Synthetic connection test. Return exactly {"answer":"pong"} and no other text.' }],
  response_format: { type: "json_object" },
});

type Binding = {
  baseUrl: string;
  api: string;
  model: string;
  synthetic: boolean;
  providers: readonly string[];
  auth: string;
  body: string;
};

type Route = { host: string; port: number; path: string };

export function piRoute(binding: Binding): Route | null {
  const { baseUrl, api, providers, auth, synthetic, body } = binding;
  if (synthetic !== true || body !== piBody || auth !== "pi:splash:api_key" ||
      !isDeepStrictEqual(providers, ["splash"]) || typeof baseUrl !== "string" ||
      api !== "openai-completions" || binding.model !== model) return null;
  if (crypto.hash("sha256", JSON.stringify([baseUrl, api, model]), "hex") !== fingerprint) return null;
  const url = new URL(baseUrl);
  return { host: url.hostname, port: Number(url.port || 80), path: "/v1/chat/completions" };
}

export function piPeer(route: Route, address: string | undefined, port: number | undefined) {
  return address === route.host && port === route.port;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validUsage(usage: unknown) {
  if (!record(usage)) return false;
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage;
  return typeof input === "number" && Number.isSafeInteger(input) && input > 0 &&
    typeof output === "number" && Number.isSafeInteger(output) && output > 0 && output <= 256 &&
    total === input + output && total <= 102400;
}

function parseUniqueJson(text: string): unknown {
  let members = 0;
  const parsed: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (record(value)) members += Object.keys(value).length;
    return value;
  });
  // Each colon outside a string represents one member before JSON.parse collapses duplicate names.
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) {
    if (token[0] === ":") members--;
  }
  if (members !== 0) throw new Error("Duplicate JSON member");
  return parsed;
}

export function piReply(status: number, contentType: string, body: string, elapsedMs: number) {
  if (status !== 200 || contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= 60000 ||
      typeof body !== "string" || Buffer.byteLength(body) > 65536) return false;
  try {
    const data = parseUniqueJson(body);
    if (!record(data) || data["error"] != null || data["object"] !== "chat.completion" || data["model"] !== model ||
        !validUsage(data["usage"])) return false;
    const choices = data["choices"];
    if (!Array.isArray(choices) || choices.length !== 1 || !record(choices[0])) return false;
    const { message, finish_reason: finish } = choices[0];
    return finish === "stop" && record(message) && message["role"] === "assistant" &&
      message["refusal"] == null && message["tool_calls"] == null && message["function_call"] == null &&
      typeof message["content"] === "string" && isDeepStrictEqual(parseUniqueJson(message["content"]), { answer: "pong" });
  } catch {
    return false;
  }
}
