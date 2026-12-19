import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { createRecall } from "../../../../src/assistant/recall.ts";
import { parse } from "../../../../src/assistant/investigate.ts";

function inputItem(message) {
  if (message.role === "user") return { role: "user", content: [{ type: "input_text", text: message.content }] };
  if (message.role === "toolResult") {
    assert(!message.isError);
    return { type: "function_call_output", call_id: message.toolCallId, output: message.content[0].text };
  }
  assert.equal(message.role, "assistant");
  return message.content.map(call => ({
    type: "function_call", name: call.name, call_id: call.id, arguments: JSON.stringify(call.arguments),
  }));
}

async function requestModel(body, send, signal, log) {
  const pin = hash("sha256", body);
  const trace = {};
  const start = performance.now();
  log({ request: pin });
  try {
    const response = await send(body, signal, trace);
    signal.throwIfAborted();
    assert.equal(response.status, 200);
    assert.equal(response.contentType?.split(";")[0]?.trim(), "application/json");
    const result = parse(response.text);
    assert(result.object === "response" && result.model === "qwen4-pi" && result.status === "completed");
    assert(!result.error && !result.incomplete_details && (result.store == null || result.store === false));
    assert(result.previous_response_id == null && result.conversation == null && result.conversation_id == null);
    const { input_tokens: input, output_tokens: output, total_tokens: total } = result.usage;
    assert([input, output, total].every(n => Number.isSafeInteger(n) && n > 0));
    assert(input + output === total && total <= 102400 && output <= 4096);
    trace.input = input;
    trace.output = output;
    return result.output.filter(item => item.type !== "reasoning");
  } finally {
    log({ pin, trace, ms: Math.round(performance.now() - start) });
  }
}

export async function runRecall({ pi, request, allowed, clarify, send, signal, log = () => {} }) {
  const session = createRecall(request, allowed, clarify, signal);
  const calls = new Set();
  const tools = session.tools.map(({ name, description, parameters }) => ({
    name, label: name, description, parameters,
    async execute(id, args) {
      const result = await session.execute(name, args);
      log({ tool: name, id });
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
    },
  }));
  let answer;
  async function stream(model, context) {
    session.check();
    const body = JSON.stringify({
      model: model.id, stream: false, store: false, reasoning: { effort: "high" }, temperature: 0,
      max_output_tokens: 4096, tools: session.tools, tool_choice: "auto", parallel_tool_calls: false,
      instructions: session.instructions, input: context.messages.filter(m => m.role !== "system").flatMap(inputItem),
    });
    const items = await requestModel(body, send, signal, log);
    session.check();
    const actions = items.filter(x => x.type === "function_call");
    const messages = items.filter(x => x.type === "message");
    assert(actions.length + messages.length === items.length);
    assert(messages.every(m => m.role === "assistant" && m.status === "completed"));
    const parts = messages.flatMap(m => m.content);
    assert(parts.every(p => p.type === "output_text" && typeof p.text === "string"));
    const text = parts.map(p => p.text).join("\n");
    let content;
    if (actions.length) {
      if (text) log({ intermediate: true });
      if (actions.some(action => action.name === "clarify")) assert.equal(actions.length, 1, "clarification requires its own turn");
      content = actions.map(action => {
        const { name, call_id: id } = action;
        assert(tools.some(t => t.name === name) && typeof id === "string" && id && !calls.has(id));
        assert(action.status == null || action.status === "completed");
        calls.add(id);
        return { type: "toolCall", id, name, arguments: parse(action.arguments) };
      });
    } else {
      assert(text.trim());
      answer = text;
      content = [{ type: "text", text }];
    }
    const message = { role: "assistant", content, timestamp: Date.now(), stopReason: actions.length ? "toolUse" : "stop" };
    return {
      result: async () => message,
      async *[Symbol.asyncIterator]() { yield { type: "done", message, reason: message.stopReason }; },
    };
  }
  await pi.runAgentLoop([{ role: "user", content: JSON.stringify(session.input), timestamp: Date.parse(request.currentTime) }],
    { messages: [], tools }, {
      model: { id: "qwen4-pi", provider: "splash" }, reasoning: "high", toolExecution: "sequential",
      convertToLlm: messages => messages,
      finishTurn({ toolResults }) {
        if (toolResults.some(result => result.isError)) throw Error("recall interrupted");
      },
    }, () => {}, signal, stream);
  session.check();
  assert(answer);
  return answer;
}
