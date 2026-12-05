import { normalizeUsageRecord } from "../../core/runs/usage-normalize.ts";
import type { NormalizedUsage } from "../../core/runs/usage-types.ts";

type Output = {
  type: string;
  name?: string;
  call_id?: string;
  namespace?: string;
  arguments?: string;
  content?: { type: string; text?: string }[];
};

export async function checkedResponse(response: Response) {
  if (response.ok) return;
  const code = (await response.json().catch(() => null))?.error?.code;
  const detail = typeof code === "string" && /^[\w.-]{1,80}$/.test(code) ? " (" + code + ")" : "";
  const reason =
    response.status === 429
      ? "ChatGPT plan quota or rate limit reached"
      : response.status === 401
        ? "ChatGPT authorization expired"
        : response.status === 403
          ? "ChatGPT plan permission denied"
          : "ChatGPT request failed";
  throw new Error(
    reason + ": HTTP " + response.status + detail + ". Reconnect ChatGPT or select another configured agent."
  );
}

export async function readCompleted(
  response: Response,
  onText: (delta: string) => void,
  onUsage: (usage: NormalizedUsage) => void
): Promise<Output[]> {
  await checkedResponse(response);
  if (!response.body) throw new Error("Empty ChatGPT response.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let size = 0;
  try {
    for (;;) {
      const { value = "", done } = await reader.read();
      size += value.length;
      if (size > 4 * 1024 * 1024) throw new Error("ChatGPT response exceeded the turn limit.");
      buffer += value;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        const event = JSON.parse(payload);
        if (event.type === "response.output_text.delta" && typeof event.delta === "string") onText(event.delta);
        if (["response.completed", "response.failed", "response.incomplete"].includes(event.type)) {
          const raw = event.response?.usage;
          const usage = normalizeUsageRecord({
            ...raw,
            cachedInputTokens: raw?.input_tokens_details?.cached_tokens,
            reasoningTokens: raw?.output_tokens_details?.reasoning_tokens
          });
          if (usage) onUsage(usage);
          if (
            event.type === "response.completed" &&
            event.response?.status === "completed" &&
            Array.isArray(event.response.output)
          )
            return event.response.output;
        }
        if (["response.incomplete", "response.failed", "error"].includes(event.type)) {
          const code = event.response?.error?.code ?? event.code;
          const detail = typeof code === "string" && /^[\w.-]{1,80}$/.test(code) ? " (" + code + ")" : "";
          throw new Error(
            "ChatGPT stopped the response" + detail + ". Check plan access or select another configured agent."
          );
        }
      }
      if (done) throw new Error("ChatGPT disconnected before completing the response.");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
