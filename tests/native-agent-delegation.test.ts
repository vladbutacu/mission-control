import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { NativeAgentRunner } from "../src/runners/native/runner.ts";
import type { HarnessTask } from "../src/core/types.ts";
import type { RunEventInput } from "../src/core/runs/events.ts";

it("returns a read-only child's finding and accounts for cached tokens from both contexts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-delegate-"));
  await ensureHarnessRepository(root);
  await writeFile(path.join(root, "example.ts"), "const answer = 42;");
  const events: RunEventInput[] = [];
  let round = 0;
  const prefixes = new Map<number, string>();
  const http: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/models")) return Response.json({ models: [{ slug: "test", visibility: "list" }] });
    const body = JSON.parse(String(init?.body));
    const actions = body.tools.flatMap((group: { tools: { name: string }[] }) => group.tools.map((t) => t.name));
    const call = (ns: string, name: string, args: unknown) => [
      { type: "function_call", namespace: ns, name, call_id: name, arguments: JSON.stringify(args) }
    ];
    const reply = (text: string) => [{ type: "message", content: [{ type: "output_text", text }] }];
    const step = round++;
    const prefix = JSON.stringify([body.instructions, body.tools, body.input[0]]);
    if (step < 2) prefixes.set(step, prefix);
    else expect(prefix).toBe(prefixes.get(step === 2 ? 1 : 0));
    let output;
    if (step === 0) {
      expect(actions).toContain("delegate_readonly");
      output = call("mission_control", "delegate_readonly", { question: "Find the answer constant." });
    } else if (step === 1) {
      expect(actions).not.toContain("write_file");
      expect(actions).not.toContain("delegate_readonly");
      expect(JSON.stringify(body.input)).toContain("Follow the ticket skill");
      output = call("workspace", "read_file", { path: "example.ts" });
    } else if (step === 2) {
      expect(body.input.at(-1)).toMatchObject({ type: "function_call_output", output: "const answer = 42;" });
      output = reply("The constant is 42.");
    } else {
      expect(body.input.at(-1)).toMatchObject({ type: "function_call_output", output: "The constant is 42." });
      output = reply("Verified the constant.");
    }
    const usage =
      step === 3
        ? { input_tokens_details: { cached_tokens: 128 } }
        : step === 1
          ? { input_tokens: 120, input_tokens_details: { cached_tokens: 64 } }
          : { output_tokens: 8 };
    return new Response(
      "data: " +
        JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage } }) +
        "\n\n"
    );
  };
  try {
    const runner = new NativeAgentRunner(false, async () => "granted", http);
    const result = await runner.runTurn({
      cwd: root,
      harnessRoot: root,
      task: { messages: [] } as unknown as HarnessTask,
      prompt: "Follow the ticket skill",
      turnNumber: 1,
      onEvent: (e) => events.push(e)
    });
    expect(result.exitCode).toBe(0);
    expect(round).toBe(4);
    const usage = events.filter((e) => e.type === "usage");
    expect(usage.map((e) => e.usage?.cachedInputTokens)).toEqual([undefined, 64, undefined, 128]);
    expect(usage.every((e) => e.usageMode === "delta")).toBe(true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it.each(["write_file", "delegate_readonly"])(
  "rejects a delegated %s call even if the provider sends it",
  async (name) => {
    let n = 0;
    const http: typeof fetch = async (url) => {
      if (String(url).endsWith("/models"))
        return Response.json({ models: [{ slug: "test", visibility: "list" }] });
      const action =
        n++ === 0 || name === "delegate_readonly"
          ? { namespace: "mission_control", name: "delegate_readonly", arguments: '{"question":"Inspect only"}' }
          : { namespace: "workspace", name: "write_file", arguments: '{"path":"file","content":"unexpected"}' };
      const output = [{ type: "function_call", call_id: "call-" + n, ...action }];
      return new Response(
        "data: " +
          JSON.stringify({ type: "response.completed", response: { status: "completed", output } }) +
          "\n\n"
      );
    };
    const runner = new NativeAgentRunner(false, async () => "granted", http);
    const result = await runner.runTurn({
      cwd: "unused",
      harnessRoot: "unused",
      task: { messages: [] } as unknown as HarnessTask,
      prompt: "Inspect",
      turnNumber: 1
    });
    expect(result.exitCode).toBe(1);
    expect(n).toBe(2);
  }
);
