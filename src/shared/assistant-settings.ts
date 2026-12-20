export type ProviderFields = {
  source: "pi" | "endpoint" | "configured";
  name?: string;
  piProvider?: string;
  model: string;
  api: "openai-responses" | "openai-completions";
  baseUrl: string;
  timeZone: string;
  maxTokens?: number;
  contextWindow?: number;
  reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh";
  allowInsecureHttp?: boolean;
};

export type ProviderInput = ProviderFields & { revision: string; apiKey?: string; clearKey?: boolean };
type Summary = ProviderFields & { credential: boolean };
export type AssistSettings = {
  unavailable?: "provider" | "configuration";
  revision: string;
  current?: Summary;
  configured?: Summary;
  profiles: { piProvider: string; model: string; api: ProviderFields["api"]; baseUrl: string }[];
};
export type ProviderReview = { review: string; changed: boolean; next: Summary };
