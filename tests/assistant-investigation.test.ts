import { reasoningInstructions } from "../src/assistant/reasoning.ts";
import { expect, it, vi } from "vitest";
import { investigate } from "../src/assistant/investigate.ts";

const wake = {
  now: "2027-01-04T10:00:00.000Z",
  trigger: { id: "e1", text: "A new notice arrived." },
  sources: { tasks: [{ id: "t1", text: "Only visible after a read." }], mail: [], calendar: null },
};

function call(name: string, args: object | string, id = "call_1") {
  return {
    type: "function_call", status: "completed", call_id: id, name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  };
}
function reply(...output: unknown[]) {
  return { status: 200, contentType: "application/json", text: JSON.stringify({
    object: "response", model: "qwen4-pi", status: "completed", store: false, output,
    usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140, output_tokens_details: { reasoning_tokens: 10 } },
  }) };
}
const report = { outcome: "suggest", note: "A suggestion in my own words.", evidence: ["e1", "t1"], channel: "inbox" };

it("starts from just the trigger and returns only the selected source to the next turn", async () => {
  const send = vi.fn().mockResolvedValueOnce(reply(call("read_tasks", {})))
    .mockResolvedValueOnce(reply(call("assess", { status: "sufficient", sources: [] }, "call_2")))
    .mockResolvedValueOnce(reply(call("finish", report, "call_3")));
  const result = await investigate(wake, send);
  expect(send).toHaveBeenCalledTimes(3);
  const [first, second, third] = send.mock.calls.map(([body]) => JSON.parse(body));
  for (const request of [first, second, third]) expect(request.instructions).toContain(reasoningInstructions);
  expect(JSON.parse(first.input[0].content[0].text).now).toBe("2027-01-04T11:00:00.000+01:00");
  const allowed = (request: typeof first) => request.tools.at(-1).parameters.properties.evidence.items.enum;
  expect(allowed(first)).toEqual(["e1"]);
  expect(second.tools.map((t: { name: string }) => t.name)).toEqual(["assess"]);
  expect(JSON.parse(third.input.at(-1).output)).toEqual({
    coverage: { tasks: "complete", mail: "unchecked", calendar: "unchecked" }, results: {},
  });
  expect(allowed(third)).toEqual(["e1", "t1"]);
  expect(JSON.stringify(first.input)).not.toContain(wake.sources.tasks[0]!.text);
  expect(second.input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_1" });
  expect(JSON.parse(second.input.at(-1).output).records).toEqual(wake.sources.tasks);
  expect(result).toMatchObject({ decision: report, reads: ["tasks"], tokens: 420 });
});

it("denies authority, unavailable grants, duplicate keys and fabricated evidence", async () => {
  for (const bad of [
    call("read_mail", {}), call("read_tasks", { owner: "other" }), call("send", {}),
    call("finish", report), call("finish", { ...report, evidence: ["e1"], approved: true }),
    call("finish", '{"note":"a","note":"b","outcome":"quiet","channel":"inbox","evidence":["e1"]}'),
  ]) {
    const send = vi.fn().mockResolvedValue(reply(bad));
    await expect(investigate({ ...wake, sources: { tasks: wake.sources.tasks } }, send)).rejects.toThrow();
    expect(send).toHaveBeenCalledOnce();
  }
});

it("distinguishes unavailable coverage from a complete empty read", async () => {
  const send = vi.fn().mockResolvedValueOnce(reply(call("read_calendar", {})))
    .mockResolvedValueOnce(reply(call("assess", { status: "retrieve", sources: ["mail"] }, "b")))
    .mockResolvedValueOnce(reply(call("finish", { ...report, outcome: "ask", evidence: ["e1"] }, "c")));
  await investigate(wake, send);
  const input = JSON.parse(send.mock.calls[2]![0]).input;
  expect(JSON.parse(input[2].output)).toEqual({ coverage: "unavailable" });
  expect(JSON.parse(input[4].output)).toEqual({
    coverage: { calendar: "unavailable", mail: "complete", tasks: "unchecked" },
    results: { mail: { coverage: "complete", records: [] } },
  });
});

it("rejects duplicate calls, repeated reads and parallel effects", async () => {
  for (const next of [call("read_tasks", {}, "b"), call("read_mail", {})]) {
    const send = vi.fn().mockResolvedValueOnce(reply(call("read_tasks", {}))).mockResolvedValueOnce(reply(next));
    await expect(investigate(wake, send)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  }
  await expect(investigate(wake, async () => reply(call("read_mail", {}), call("read_tasks", {}, "b"))))
    .rejects.toThrow("multiple outputs");
});

it("bounds the whole investigation even if the transport ignores cancellation", async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn().mockResolvedValueOnce(reply(call("read_tasks", {}))).mockReturnValue(new Promise(() => {}));
    const result = expect(investigate(wake, send)).rejects.toThrow("deadline");
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(send).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("projects only authorized fields across all requests", async () => {
  const exposed = { ...wake, trigger: { ...wake.trigger, hidden: "sentinel" },
    sources: { tasks: [{ ...wake.sources.tasks[0]!, hidden: "sentinel" }] } };
  const send = vi.fn().mockResolvedValueOnce(reply(call("read_tasks", {})))
    .mockResolvedValueOnce(reply(call("assess", { status: "sufficient", sources: [] }, "b")))
    .mockResolvedValueOnce(reply(call("finish", report, "next")));
  await investigate(exposed, send);
  expect(JSON.stringify(send.mock.calls)).not.toContain("sentinel");
});

it("never spends a second request after the cumulative budget is exhausted", async () => {
  const response = reply(call("read_tasks", {}));
  const parsed = JSON.parse(response.text);
  Object.assign(parsed.usage, { input_tokens: 102360, total_tokens: 102400 });
  const send = vi.fn().mockResolvedValue({ ...response, text: JSON.stringify(parsed) });
  await expect(investigate(wake, send)).rejects.toThrow("budget");
  expect(send).toHaveBeenCalledOnce();
});

it("cannot cite only a timer to suggest an action", async () => {
  const input = { ...wake, trigger: { id: "review:2", text: "Scheduled review" } };
  const send = vi.fn().mockResolvedValue(reply(call("finish", { ...report, evidence: ["review:2"] })));
  await expect(investigate(input, send)).rejects.toThrow("evidence");
});

it("reads two complementary sources serially and offers only finish with the combined evidence", async () => {
  const send = vi.fn().mockResolvedValueOnce(reply(call("read_mail", {})))
    .mockResolvedValueOnce(reply(call("assess", { status: "retrieve", sources: ["tasks", "calendar"] }, "b")))
    .mockResolvedValueOnce(reply(call("finish", report, "c")));
  const check = vi.fn();
  const result = await investigate(wake, send, undefined, check);
  expect(check.mock.calls).toEqual([["mail"], ["tasks"], ["calendar"]]);
  expect(result).toEqual({ decision: report, reads: ["mail", "tasks", "calendar"], tokens: 420 });
  const assessment = JSON.parse(send.mock.calls[1]![0]);
  expect(assessment.tools[0].parameters.properties.sources.items.enum).toEqual(["calendar", "tasks"]);
  const final = JSON.parse(send.mock.calls[2]![0]);
  expect(final.tools).toHaveLength(1);
  expect(final.tools[0].name).toBe("finish");
  expect(final.input).toHaveLength(5);
  expect(final.input[4]).toMatchObject({ type: "function_call_output", call_id: "b" });
  expect(JSON.parse(final.input[4].output)).toEqual({
    coverage: { mail: "complete", tasks: "complete", calendar: "unavailable" },
    results: { tasks: { coverage: "complete", records: wake.sources.tasks }, calendar: { coverage: "unavailable" } },
  });
});

it("validates the entire assessment before accessing any follow-up source", async () => {
  const sources = { tasks: wake.sources.tasks, get mail(): never { throw Error("unauthorized access"); } };
  for (const bad of [
    call("finish", report, "b"), call("read_mail", {}, "b"),
    ...[[], ["mail", "mail"], ["mail", "tasks"], ["mail", "calendar"], ["mail", "unknown"], "mail"]
      .map(value => call("assess", { status: "retrieve", sources: value }, "b")),
    call("assess", { status: "unresolved", sources: ["mail"] }, "b"),
    call("assess", { status: "sufficient", sources: ["mail"] }, "b"),
    call("assess", { status: "retrieve", sources: ["mail"], reason: "private" }, "b"),
    call("assess", { status: "guess", sources: [] }, "b"),
    call("assess", { status: "sufficient" }, "b"),
  ]) {
    const send = vi.fn().mockResolvedValueOnce(reply(call("read_tasks", {}))).mockResolvedValueOnce(reply(bad));
    await expect(investigate({ ...wake, sources }, send)).rejects.toThrow(/denied tool|invalid assessment/);
    expect(send).toHaveBeenCalledTimes(2);
  }
});

it("keeps trigger-only silence available without reading any records", async () => {
  const quiet = { ...report, outcome: "quiet", evidence: ["e1"] };
  const send = vi.fn().mockResolvedValueOnce(reply(call("finish", quiet)));
  const check = vi.fn();
  expect(await investigate(wake, send, undefined, check)).toEqual({ decision: quiet, reads: [], tokens: 140 });
  expect(check).not.toHaveBeenCalled();
});
