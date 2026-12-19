import assert from "node:assert/strict";
import { test } from "node:test";
import { renderReport } from "../scripts/report.mjs";

const run = { id: "fixture", strategy: "baseline", pin: "model-a" };
const tick = { now: "2030-01-01T10:00Z", trigger: "timer", exchanges: [] };
const exchange = {
  body: JSON.stringify({
    instructions: "Check availability",
    model: "example",
    input: [
      { role: "user", content: "calendar" },
      { type: "function_call_output", output: "busy" },
    ],
    tools: [{ name: "lookup" }],
  }),
  call: { name: "fetch", arguments: '{"key":"schedule"}', call_id: "call-a" },
  input: 31,
  output: 13,
  elapsed: 101,
  requestHash: "req-a",
  responseHash: "res-a",
};

test("shows requests, visible calls, decisions, totals and review", () => {
  const decision = { outcome: "defer", channel: "local", note: "Wait", evidence: ["meeting"] };
  const html = renderReport({
    ...run,
    attempts: [{ ...tick, exchanges: [exchange, exchange], decision }],
    review: "Consistent",
  });
  for (const value of [
    "baseline",
    "model-a",
    "Check availability",
    "example",
    "calendar",
    "busy",
    "lookup",
    "fetch",
    "schedule",
    "call-a",
    "req-a",
    "res-a",
    "defer",
    "local",
    "Wait",
    "meeting",
    "Consistent",
    ">62<",
    ">26<",
    ">202<",
    "Raw responses",
    "<details",
    "<summary",
  ]) {
    assert.ok(html.includes(value), value);
  }
});

test("distinguishes no ticks, skipped ticks and failures", () => {
  assert.match(renderReport({ ...run, attempts: [] }), /No ticks/);
  const html = renderReport({ ...run, attempts: [tick, { ...tick, error: "timeout" }] });
  assert.match(html, /Skipped/);
  assert.match(html, /timeout/);
  assert.doesNotMatch(html, /Independent review|undefined|NaN/);
});

test("keeps long payloads intact and treats markup as text", () => {
  const attack = "</pre><script>alert(1)</script><img src=x>&";
  const large = "x".repeat(100_000);
  const record = {
    ...exchange,
    body: JSON.stringify({ input: attack + large }),
    call: { name: attack, arguments: attack, call_id: attack },
  };
  const html = renderReport({ ...run, id: attack, review: attack, attempts: [{ ...tick, exchanges: [record] }] });
  assert.match(html, /Content-Security-Policy.*default-src 'none'/);
  assert.doesNotMatch(html, /<script|<img|<link/i);
  assert.match(html, /&lt;script&gt;/);
  assert.ok(html.includes(large));
});

test("uses original step numbers on resume and leaves detailed notes folded", () => {
  const html = renderReport({ ...run, offset: 4, attempts: [tick], review: "recorded" });
  assert.match(html, /Step 5 ·/);
  assert.match(html, /<summary>Independent review<\/summary>/);
});
