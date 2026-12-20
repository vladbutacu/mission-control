import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../scripts/manifest.mjs";

export function sample(
  root,
  {
    change = () => {},
    id = "example",
    strategy = "first",
    note = "toy",
    channel = "inbox",
    triggerId = "a",
    outcome = "quiet",
    now = "2027-01-03T11:00:00.000Z",
  } = {},
) {
  const save = (name, data) => writeFileSync(join(root, name), data);
  const pin = digest("toy program");
  const decision = { outcome, channel, note, evidence: [triggerId] };
  const input = [
    {
      role: "user",
      content: [
        { type: "input_text", text: JSON.stringify({ now, trigger: { id: triggerId, text: "Sample event" } }) },
      ],
    },
  ];
  const body = JSON.stringify({
    model: "toy",
    instructions: "Test",
    input,
    tools: [{ name: "finish" }],
    store: false,
    stream: false,
    parallel_tool_calls: false,
  });
  const requestHash = digest(body);
  const line = {
    n: 1,
    input: 10,
    output: 20,
    reasoning: 0,
    elapsed: 50,
    body,
    requestHash,
    responseHash: digest("toy response"),
    sent: true,
    peerVerified: true,
    modelVerified: true,
    status: "completed",
    call: { name: "finish", call_id: "abc", arguments: JSON.stringify(decision) },
  };
  const tick = { now: "2027-01-03T10:00:00.000Z", trigger: "tick", inputTokens: 0, outputTokens: 0, elapsedMs: 1 };
  const attempt = { now, trigger: "event", inputTokens: 10, outputTokens: 20, elapsedMs: 55, modelMs: 50 };
  if (outcome === "suggest")
    Object.assign(attempt, {
      proposal: { action: note, channel },
      presentedAt: new Date(Date.parse(now) + 55).toISOString(),
    });
  const step = structuredClone({ attempt, decision });
  const receipt = {
    pin,
    trial: { id, strategy, mode: "continuous", attempts: [tick, attempt] },
    wakes: [{ now, n: 1, result: { tokens: 30, decision, evidence: [triggerId] } }],
  };
  change({ receipt, line, step });
  const trace = [{ attempt: 1, hash: line.requestHash }, line].map((x) => JSON.stringify(x)).join("\n") + "\n";
  receipt.trace = digest(trace);
  save("receipt.json", JSON.stringify(receipt));
  save("trace.jsonl", trace);
  save("steps.jsonl", JSON.stringify({ attempt: tick }) + "\n" + JSON.stringify(step) + "\n");
  return pin;
}
