import type { AgentToolCall } from "@earendil-works/pi-agent-core";
import type { Inference, Request } from "./inference.ts";

import { channel } from "node:diagnostics_channel";

export class ContextExceeded extends Error {}

const usage = channel("mission-control.assistant.usage");

type Row = Record<string, unknown>;

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid inference response");
}

function row(value: unknown): Row {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}

function list(value: unknown): Row[] {
  check(Array.isArray(value));
  return value.map(row);
}

function completed(item: Row) {
  check(item["status"] === undefined || item["status"] === "completed");
  check(!item["error"] && !item["refusal"] && !item["incomplete_details"]);
}

function responses(reply: Row) {
  const calls: Row[] = [];
  const text: string[] = [];
  const output = list(reply["output"]);
  for (const item of output) {
    completed(item);
    if (item["type"] === "reasoning") {
      check(item["encrypted_content"] == null || typeof item["encrypted_content"] === "string");
      if (item["summary"] != null) {
        for (const block of list(item["summary"])) {
          check(block["type"] === "summary_text" && typeof block["text"] === "string");
        }
      }
      continue;
    }
    if (item["type"] === "function_call") {
      calls.push({ ...item, id: item["call_id"] });
      continue;
    }
    check(item["type"] === "message" && (item["role"] ?? "assistant") === "assistant");
    for (const block of list(item["content"])) {
      check(block["type"] === "output_text" && typeof block["text"] === "string");
      text.push(block["text"]);
    }
  }
  return { output, calls, text: text.join("\n") };
}

function chat(reply: Row) {
  const choices = list(reply["choices"]);
  const choice = choices[0];
  check(choices.length === 1 && choice);
  const message = row(choice["message"]);
  completed(message);
  check((message["role"] ?? "assistant") === "assistant" && !message["function_call"]);
  const calls = list(message["tool_calls"] ?? []).map(item => {
    check((item["type"] ?? "function") === "function");
    return { ...row(item["function"]), id: item["id"] };
  });
  const finish = choice["finish_reason"];
  check(finish === undefined || finish === (calls.length ? "tool_calls" : "stop"));
  const text = message["content"] ?? "";
  check(typeof text === "string");
  return { calls, text };
}

export function provider(profile: Inference, url: string, request: Request, signal: AbortSignal) {
  const { model, apiKey, reasoning, maxTokens } = profile;
  const native = profile.api === "openai-responses";
  const history: Row[] = request.turns.flatMap(({ text, answer }) => [
    { role: "user", content: text }, { role: "assistant", content: answer },
  ]);
  history.push({ role: "user", content: request.text });
  if (!native) history.unshift({ role: "system", content: request.instructions });
  const names = new Set(request.tools.map(tool => tool.name));
  check(names.size === request.tools.length);
  const tools = request.tools.map(({ name, description, parameters }) => {
    const declaration = { name, description, parameters };
    return native ? { type: "function", ...declaration, strict: false } : { type: "function", function: declaration };
  });
  const seen = new Set<string>();

  function parseCall(item: Row): AgentToolCall {
    const { id, name, arguments: raw } = item;
    check(typeof id === "string" && id.trim() && !seen.has(id));
    check(typeof name === "string" && names.has(name) && typeof raw === "string");
    seen.add(id);
    const args = JSON.parse(raw, (key, value: unknown) => {
      check(!["__proto__", "constructor", "prototype"].includes(key));
      return value;
    });
    return { type: "toolCall", id, name, arguments: row(args) as AgentToolCall["arguments"] };
  }

  async function next() {
    signal.throwIfAborted();
    const options = native
      ? { input: history, instructions: request.instructions, store: false, max_output_tokens: maxTokens,
        include: tools.length && (reasoning || new URL(url).hostname === "api.openai.com")
          ? ["reasoning.encrypted_content"] : undefined,
        reasoning: reasoning && { effort: reasoning } }
      : { messages: history, max_completion_tokens: maxTokens, reasoning_effort: reasoning };
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", ...(apiKey && { Authorization: "Bearer " + apiKey }) },
      body: JSON.stringify({ model, stream: false, tools: tools.length ? tools : undefined, ...options }),
    });
    if (response.status === 413) throw new ContextExceeded();
    if (response.status === 400 || response.status === 422) {
      const problem = await response.json().catch(() => undefined);
      if (problem?.error?.code === "context_length_exceeded") throw new ContextExceeded();
    }
    check(response.ok);
    const reply = row(await response.json());
    signal.throwIfAborted();
    completed(reply);
    if (usage.hasSubscribers && reply["usage"] && typeof reply["usage"] === "object") {
      const counts = reply["usage"] as Row;
      const input = counts["input_tokens"] ?? counts["prompt_tokens"];
      const output = counts["output_tokens"] ?? counts["completion_tokens"];
      if (Number.isSafeInteger(input) && Number.isSafeInteger(output)) usage.publish({ input, output });
    }
    check(["previous_response_id", "conversation", "conversation_id", "function_call", "tool_calls"]
      .every(key => reply[key] == null));
    const actual = reply["model"];
    check(actual === undefined || actual === model || (typeof actual === "string" &&
      actual.startsWith(model + "-") && /^\d{4}-\d{2}-\d{2}$/.test(actual.slice(model.length + 1))));
    const result = native ? responses(reply) : chat(reply);
    const calls = result.calls.map(parseCall);
    if (calls.length) {
      if ("output" in result) history.push(...result.output);
      else history.push({
        role: "assistant",
        tool_calls: calls.map(({ id, name, arguments: args }) => ({
          type: "function", id, function: { name, arguments: JSON.stringify(args) },
        })),
      });
    } else check(result.text.trim());
    return { calls, text: result.text.trim() };
  }

  function result(id: string, output: string) {
    history.push(native ? { type: "function_call_output", call_id: id, output }
      : { role: "tool", tool_call_id: id, content: output });
  }
  return { next, result };
}
