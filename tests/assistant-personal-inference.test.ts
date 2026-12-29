import { afterEach, expect, test, vi } from "vitest";
import { createInference, type Inference } from "../src/assistant/personal/inference.ts";

const profile: Inference = { name: "test", baseUrl: "http://127.0.0.1:8080/v1/", model: "custom", api: "openai-responses" };
const request = { text: "Next?", instructions: "Help", turns: [{ text: "Hello", answer: "Hi" }], tools: [] };
const signal = new AbortController().signal;
afterEach(() => { vi.unstubAllGlobals(); });

test("rejects unsafe destinations during configuration", () => {
  for (const baseUrl of ["http://localhost.example", "https://x/key?hidden", "https://x/#", "https://a:b@x", "file:///x"]) {
    expect(() => createInference({ ...profile, baseUrl })).toThrow(/destination/);
  }
  expect(createInference({ ...profile, baseUrl: "http://lan", allowInsecureHttp: true })).toBeTypeOf("function");
});

function fake(...replies: unknown[]) {
  const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json(replies.shift()));
  vi.stubGlobal("fetch", post);
  return post;
}

const call = { type: "function_call", call_id: "r1", name: "lookup", arguments: '{"id":"x"}' };
const answer = { type: "message", content: [{ type: "output_text", text: "Done" }] };
const execute = vi.fn(async () => ({ value: "read" }));
const tools = [{ name: "lookup", description: "lookup", parameters: {
  type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
}, execute }];

test("Responses sends only authorized calls and returns the final answer", async () => {
  const post = fake({ output: [call] }, { model: "custom-2026-01-01", output: [{ type: "reasoning" }, answer] });
  expect(await createInference(profile)({ ...request, tools }, signal)).toBe("Done");
  expect(execute).toHaveBeenCalledWith({ id: "x" }, signal);
  expect(post).toHaveBeenCalledWith("http://127.0.0.1:8080/v1/responses", expect.objectContaining({ redirect: "error", signal }));
  expect(JSON.parse(String(post.mock.calls[1]?.[1].body))).toEqual({
    model: "custom", stream: false, store: false, instructions: "Help",
    input: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" },
      { role: "user", content: "Next?" }, call, { type: "function_call_output", call_id: "r1", output: '{"value":"read"}' }],
    tools: [expect.objectContaining({ type: "function", name: "lookup" })],
  });
});

test("chat uses native function messages and optional settings", async () => {
  const chatCall = { id: "a", type: "function", function: { name: call.name, arguments: call.arguments } };
  const post = fake({ choices: [{ message: { tool_calls: [chatCall] } }] },
    { choices: [{ message: { content: "Done", reasoning_content: "private" } }] });
  const infer = createInference({ ...profile, api: "openai-completions", apiKey: "test-key", maxTokens: 200, reasoning: "low" });
  expect(await infer({ ...request, tools }, signal)).toBe("Done");
  const [url, init] = post.mock.calls[1]!;
  expect(url).toBe("http://127.0.0.1:8080/v1/chat/completions");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-key");
  expect(JSON.parse(String(init.body))).toMatchObject({
    max_completion_tokens: 200, reasoning_effort: "low",
    messages: expect.arrayContaining([{ role: "system", content: "Help" }, { role: "assistant", tool_calls: [chatCall] },
      { role: "tool", tool_call_id: "a", content: '{"value":"read"}' }]),
  });
});

test("rejects malformed, unauthorized, stale or incomplete calls before executing", async () => {
  execute.mockClear();
  for (const reply of [{ output: [call, call] }, { output: [{ ...call, arguments: "[]" }] },
    { output: [{ ...call, name: "write" }] }, { output: [{ ...call, arguments: "{}" }] },
    { output: [{ type: "reasoning", encrypted_content: 42 }, call] },
    { model: "other", output: [call] }, { status: "incomplete", output: [call] }]) {
    const post = fake(reply);
    await expect(createInference(profile)({ ...request, tools }, signal)).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  }
  expect(execute).not.toHaveBeenCalled();
  fake({ output: [call] }, { output: [call] });
  await expect(createInference(profile)({ ...request, tools }, signal)).rejects.toThrow();
  expect(execute).toHaveBeenCalledTimes(1);
});

test("no tools, fallback or raw transport errors", async () => {
  const post = fake({ output: [call] });
  const infer = createInference(profile);
  await expect(infer(request, signal)).rejects.toThrow();
  expect(JSON.parse(String(post.mock.calls[0]?.[1].body))).not.toHaveProperty("tools");
  post.mockRejectedValueOnce(Error("test-key"));
  await expect(infer(request, signal)).rejects.toThrow(/^Inference unavailable$/);
  await expect(infer(request, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(post).toHaveBeenCalledTimes(2);
});

test("rejects calls tied to prior provider state", async () => {
  execute.mockClear();
  fake({ previous_response_id: "stale", output: [call] }, { output: [answer] });
  await expect(createInference(profile)({ ...request, tools }, signal)).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

test("cancelled response cannot start a tool", async () => {
  execute.mockClear();
  const controller = new AbortController();
  vi.stubGlobal("fetch", async () => {
    controller.abort();
    return Response.json({ output: [call] });
  });
  await expect(createInference(profile)({ ...request, tools }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(execute).not.toHaveBeenCalled();
});

test("Responses preserves ordered reasoning and assistant output during tool continuation", async () => {
  const output = [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
    { ...answer, role: "assistant", phase: "commentary" }, { ...call, id: "fc_1" }];
  const post = fake({ output }, { output: [answer] });
  expect(await createInference({ ...profile, reasoning: "low" })({ ...request, tools }, signal)).toBe("Done");
  const body = JSON.parse(String(post.mock.calls[1]?.[1].body));
  expect(body.input.slice(3, -1)).toEqual(output);
  expect(body.include).toEqual(["reasoning.encrypted_content"]);
});

test("failed declared read returns a generic result and permits recovery", async () => {
  execute.mockRejectedValueOnce(Error("private details"));
  const post = fake({ output: [call] }, { output: [answer] });
  expect(await createInference(profile)({ ...request, tools }, signal)).toBe("Done");
  expect(JSON.parse(String(post.mock.calls[1]?.[1].body)).input.at(-1)).toEqual({
    type: "function_call_output", call_id: "r1", output: '{"error":"Read failed"}',
  });
});

test("cancellation during a failed read stops continuation", async () => {
  const controller = new AbortController();
  execute.mockImplementationOnce(async () => {
    controller.abort();
    throw Error("cancelled");
  });
  const post = fake({ output: [call] });
  await expect(createInference(profile)({ ...request, tools }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(post).toHaveBeenCalledTimes(1);
});

test("reports only usage counts for each round without limiting repeated tools", async () => {
  const { channel } = await import("node:diagnostics_channel");
  const usage = channel("mission-control.assistant.usage");
  const observe = vi.fn();
  usage.subscribe(observe);
  try {
    fake({ output: [call], usage: { input_tokens: 120, output_tokens: 5, secret: "private" } },
      { output: [answer], usage: { input_tokens: 145, output_tokens: 12 } });
    expect(await createInference(profile)({ ...request, tools }, signal)).toBe("Done");
    expect(observe.mock.calls.map(([value]) => value)).toEqual([
      { input: 120, output: 5 }, { input: 145, output: 12 },
    ]);
  } finally { usage.unsubscribe(observe); }
});

test("bounds repeated tool rounds even with fresh IDs and permits a later request", async () => {
  const post = fake(...Array.from({ length: 60 }, (_, i) => ({ output: [{ ...call, call_id: "r" + i }] })), { output: [answer] });
  await expect(createInference(profile)({ ...request, tools }, signal)).rejects.toThrow();
  expect(post.mock.calls.length).toBeLessThanOrEqual(40);
  fake({ output: [answer] });
  expect(await createInference(profile)(request, signal)).toBe("Done");
});

test("rejects a tool burst before executing any calls", async () => {
  execute.mockClear();
  fake({ output: Array.from({ length: 100 }, (_, i) => ({ ...call, call_id: "r" + i })) }, { output: [answer] });
  await expect(createInference(profile)({ ...request, tools }, signal)).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

test("shrinks active history on overflow without replaying tools or editing saved turns", async () => {
  const turns = [{ text: "Old", answer: "Earlier" }, ...request.turns];
  const post = fake({ output: [call] }, { output: [answer] });
  post.mockResolvedValueOnce(Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 }));
  expect(await createInference(profile)({ ...request, turns, tools }, signal)).toBe("Done");
  expect(JSON.parse(String(post.mock.calls[1]![1].body)).input.map((m: { content: string }) => m.content))
    .toEqual(["Hello", "Hi", "Next?"]);
  expect(turns).toHaveLength(2);
});

test("reserves output and tool space when choosing whole exchanges", async () => {
  const turns = [{ text: "Old", answer: "x".repeat(10000) }, ...request.turns];
  const post = fake({ output: [answer] });
  await createInference({ ...profile, contextWindow: 4096, maxTokens: 1024 })({ ...request, turns, tools }, signal);
  expect(JSON.parse(String(post.mock.calls[0]![1].body)).input.map((m: { content: string }) => m.content))
    .toEqual(["Hello", "Hi", "Next?"]);
});

test("does not signal a restartable batch after tools ran and no history remains", async () => {
  execute.mockClear();
  fake().mockResolvedValueOnce(Response.json({ output: [call] })).mockResolvedValueOnce(new Response(null, { status: 413 }));
  await expect(createInference(profile)({ ...request, turns: [], tools }, signal)).rejects.toThrow("Inference unavailable");
  expect(execute).toHaveBeenCalledTimes(1);
});

test("keeps the active tool exchange intact on a later context rejection", async () => {
  execute.mockClear();
  const post = fake({ output: [answer] });
  post.mockResolvedValueOnce(Response.json({ output: [call] })).mockResolvedValueOnce(new Response(null, { status: 413 }));
  await expect(createInference(profile)({ ...request, tools }, signal)).resolves.toBe("Done");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(post.mock.calls[2]![1].body)).input).toEqual([
    { role: "user", content: "Next?" }, call,
    { type: "function_call_output", call_id: "r1", output: '{"value":"read"}' },
  ]);
});

test("rechecks the active source scope before every model round", async () => {
  const post = fake({ output: [call] }, { output: [answer] });
  let active = true;
  const beforeRound = vi.fn(() => { if (!active) throw Error("Source access changed"); });
  const read = vi.fn(async () => { active = false; return { value: "revoked evidence" }; });
  const scopedTools = [{ ...tools[0]!, execute: read }];
  await expect(createInference(profile)({ ...request, tools: scopedTools, beforeRound }, signal)).rejects.toThrow("Inference unavailable");
  expect(beforeRound).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledTimes(1);
});

test("waits for provider access checks before sending any prior evidence", async () => {
  const post = fake({ output: [answer] });
  const controller = new AbortController();
  const beforeRound = async () => {
    await Promise.resolve();
    controller.abort();
  };
  await expect(createInference(profile)({ ...request, beforeRound }, controller.signal)).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});
