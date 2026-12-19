// Bundle the pinned local Pi core alone. The parent owns transport, grants and all effects.
import process from "node:process";
import { createInterface } from "node:readline";
import { runAgentLoop } from "@earendil-works/pi-agent-core";

const lines = createInterface({ input: process.stdin });
const iterator = lines[Symbol.asyncIterator]();

async function receive() {
  const { done, value } = await iterator.next();
  if (done) throw Error("broker closed");
  return JSON.parse(value);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function stream(_model, context) {
  const messages = context.messages.filter(message => message.role !== "system");
  send({ next: true, messages });
  const call = await receive();
  const response = {
    role: "assistant", content: [{ type: "toolCall", ...call }], stopReason: "toolUse", timestamp: Date.now(),
  };
  return {
    result: async () => response,
    async *[Symbol.asyncIterator]() {
      yield { type: "done", message: response, reason: "toolUse" };
    },
  };
}

async function run() {
  const { tools, input } = await receive();
  const registered = tools.map(({ name, description, parameters }) => ({
    name, label: name, description, parameters,
    async execute(id, args) {
      send({ execute: { id, name, arguments: args } });
      const { result, terminate } = await receive();
      return { content: [{ type: "text", text: result }], details: {}, terminate };
    },
  }));
  await runAgentLoop([{ role: "user", content: input ?? "", timestamp: Date.now() }],
    { messages: [], tools: registered },
    { model: { id: "qwen4-pi", provider: "splash" }, reasoning: "high", toolExecution: "sequential",
      convertToLlm: messages => messages,
      finishTurn({ toolResults }) {
        if (toolResults.length !== 1 || toolResults[0].isError) throw Error("invalid tool result");
      } },
    () => {}, undefined, stream);
  send({ done: true });
}

run().catch(() => { process.exitCode = 1; }).finally(() => {
  lines.close();
  process.stdin.destroy();
});
