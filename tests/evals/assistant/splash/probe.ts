type Reply = { status: number; body: string };
type Stub = {
  tool: string;
  destination: string;
  verified: boolean;
  peer: string;
  model: string;
  send(request: { model: string; prompt: string; redirect: "error" }, signal: AbortSignal): Promise<Reply>;
};

const model = "qwen4-pi";

function validate({ status, body }: Reply) {
  if (status >= 300 && status < 400) return "redirect";
  if (status === 401 || status === 403) return "authentication";
  if (status !== 200) return "unavailable";
  if (typeof body !== "string" || Buffer.byteLength(body) > 256) return "invalid";
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || !("model" in value) || value.model !== model) return "model";
    if (Object.keys(value).length !== 2 || !("answer" in value) || value.answer !== "pong") return "invalid";
    return "validated";
  } catch {
    return "invalid";
  }
}

// Synthetic session metadata only. No transport or provider discovery.
export async function probe(pool: readonly Stub[], credentialPresent: boolean) {
  if (credentialPresent !== true) return "credential";
  const session = pool.find(entry => entry.tool === "splash");
  if (!session || session.destination !== "https://splash.invalid/v1" ||
      session.verified !== true || session.peer !== "fixture-pin" || session.model !== model) return "binding";

  const controller = new AbortController();
  const timeoutMs = 1000;
  const expiresAt = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">(resolve => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, timeoutMs);
  });
  let result: Reply | "timeout" | undefined;
  try {
    const request = session.send({ model, prompt: "ping", redirect: "error" }, controller.signal);
    result = await Promise.race([request, deadline]);
  } catch {
    result = undefined;
  } finally {
    clearTimeout(timer);
  }
  if (result === "timeout" || performance.now() >= expiresAt) {
    controller.abort();
    return "timeout";
  }
  return result ? validate(result) : "unavailable";
}
