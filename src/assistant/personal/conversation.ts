import { runAgentLoop, type AgentLoopConfig, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Inference, Request } from "./inference.ts";
import { ContextExceeded, provider } from "./provider.ts";

export async function converse(profile: Inference, url: string, request: Request, signal: AbortSignal) {
  try {
    signal.throwIfAborted();
    const transport = provider(profile, url, request, signal);
    const tools: AgentTool[] = request.tools.map(({ name, description, parameters, execute }) => ({
      name, label: name, description, parameters,
      async execute(id, args) {
        signal.throwIfAborted();
        let value: unknown;
        try {
          value = await execute(args, signal);
        } catch {
          value = { error: "Read failed" };
        }
        const text = JSON.stringify(value);
        signal.throwIfAborted();
        if (typeof text !== "string") throw Error("Missing tool result");
        transport.result(id, text);
        return { content: [{ type: "text", text }], details: {} };
      },
    }));
    let answer = "";
    async function stream() {
      const { calls, text } = await transport.next();
      if (!calls.length) answer = text;
      const message = {
        role: "assistant", timestamp: Date.now(), stopReason: calls.length ? "toolUse" : "stop",
        content: calls.length ? calls : [{ type: "text", text }],
      };
      return {
        result: async () => message,
        async *[Symbol.asyncIterator]() {
          yield { type: "done", message, reason: message.stopReason };
        },
      };
    }
    // Pi requires SDK metadata and a writable stream. The custom transport only supplies completed turns.
    const model = { id: profile.model, provider: profile.name, api: profile.api, baseUrl: profile.baseUrl,
      contextWindow: profile.contextWindow, maxTokens: profile.maxTokens } as AgentLoopConfig["model"];
    await runAgentLoop([{ role: "user", content: request.text, timestamp: Date.now() }],
      { messages: [], tools }, {
        model, toolExecution: "sequential", convertToLlm: messages => messages,
        finishTurn({ toolResults }) {
          if (toolResults.some(item => item.isError)) throw Error("Tool failed");
        },
      }, () => {}, signal, stream as unknown as StreamFn);
    signal.throwIfAborted();
    if (!answer) throw Error("Missing answer");
    return answer;
  } catch (error) {
    if (error instanceof ContextExceeded) throw error;
    if (signal.aborted) throw new DOMException("Inference cancelled", "AbortError");
    throw Error("Inference unavailable");
  }
}
