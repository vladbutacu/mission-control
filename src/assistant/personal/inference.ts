import { converse } from "./conversation.ts";
import { isIPv4 } from "node:net";

export type Inference = {
  name: string;
  api: "openai-responses" | "openai-completions";
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxTokens?: number;
  contextWindow?: number;
  reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh";
  allowInsecureHttp?: boolean;
};

export type ReadTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: unknown, signal: AbortSignal) => Promise<unknown>;
};

export function createInference(profile: Inference) {
  const { baseUrl, api } = profile;
  const invalid = new Error("Invalid inference destination");
  if (!/^https?:\/\/[^/]/i.test(baseUrl) || /[?#\\\s]/.test(baseUrl) || !URL.canParse(baseUrl)) throw invalid;
  const url = new URL(baseUrl);
  const host = url.hostname;
  const local = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
  if (url.username || url.password || (url.protocol === "http:" && !local && profile.allowInsecureHttp !== true)) throw invalid;
  if (api !== "openai-responses" && api !== "openai-completions") throw invalid;
  url.pathname = url.pathname.replace(/\/+$/, "") + (api === "openai-responses" ? "/responses" : "/chat/completions");
  const selected = { ...profile };
  return (request: Request, signal: AbortSignal) => converse(selected, url.href, request, signal);
}

export type Request = {
  text: string;
  turns: { text: string; answer: string }[];
  instructions: string;
  tools: ReadTool[];
  beforeRound?: () => void | Promise<void>;
};
