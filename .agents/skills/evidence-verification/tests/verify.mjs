import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeze, verify, digest } from "../scripts/manifest.mjs";
import { loadRun } from "../scripts/run.mjs";
import { sample } from "./sample.mjs";

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "evidence-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test("replays a bound decision, keeps skipped ticks distinct and catches trace drift", (t) => {
  const dir = folder(t);
  const pin = sample(dir);
  const run = loadRun(dir, pin);
  assert.equal(run.attempts[0].exchanges.length, 0);
  assert.equal(run.attempts[1].decision.outcome, "quiet");
  assert.throws(() => loadRun(dir, "a".repeat(64)), /pin/);
  writeFileSync(join(dir, "trace.jsonl"), "{}");
  assert.throws(() => loadRun(dir), /trace digest/);
});

test("rejects altered links, accounting, model settings and unpaired steps even if the trace is rehashed", (t) => {
  for (const change of [
    (x) => x.receipt.wakes[0].result.tokens++,
    (x) => (x.line.peerVerified = false),
    (x) => (x.line.requestHash = "1".repeat(64)),
    (x) => (x.line.call.arguments = "{}"),
    (x) => (x.step.attempt.trigger = "tick"),
    (x) => x.receipt.trial.attempts.reverse(),
    (x) => x.line.n++,
    (x) => (x.line.input = -1),
    (x) => (x.line.body = "bad"),
    (x) => (x.line.status = "incomplete"),
  ]) {
    const dir = folder(t);
    sample(dir, { change });
    assert.throws(() => loadRun(dir));
  }
});

function requestClock(t, utc, local, zone = "Europe/Amsterdam") {
  const dir = folder(t);
  const pin = sample(dir, {
    now: utc,
    change({ line }) {
      const body = JSON.parse(line.body);
      const input = body.input[0].content[0];
      input.text = JSON.stringify({ ...JSON.parse(input.text), now: local, zone });
      line.body = JSON.stringify(body);
      line.requestHash = digest(line.body);
    },
  });
  return () => loadRun(dir, pin);
}

test("matches the local request clock to the canonical receipt across both Amsterdam offsets", (t) => {
  for (const [utc, local] of [
    ["2027-01-03T11:00:00.000Z", "2027-01-03T12:00:00.000+01:00"],
    ["2027-06-30T22:30:00.003Z", "2027-07-01T00:30:00.003+02:00"],
    ["2027-10-31T00:30:00.000Z", "2027-10-31T02:30:00.000+02:00"],
    ["2027-10-31T01:30:00.000Z", "2027-10-31T02:30:00.000+01:00"],
  ]) {
    assert.equal(requestClock(t, utc, local)().attempts.at(-1).now, utc);
  }
});

test("rejects a shifted request clock, false local offset, wrong zone or impossible wall date", (t) => {
  const utc = "2027-03-02T11:00:00.000Z";
  for (const [local, zone] of [
    [utc, "Europe/London"],
    ["2027-03-02T12:00:00.001+01:00"],
    ["2027-03-02T13:00:00.000+02:00"],
    ["2027-03-02T12:00:00.000+01:00", "Europe/London"],
    ["2027-02-30T12:00:00.000+01:00"],
    ["2027-03-02T12:00:00+01:00"],
    ["2027-03-02T12:00:00.000"],
  ]) assert.throws(requestClock(t, utc, local, zone), /request time/);
});

test("manifest pins exact bytes, disallows traversal, duplicate paths and symlinks", (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "a file"), "ok");
  symlinkSync("a file", join(dir, "alias"));
  const manifest = freeze(dir, ["a file"]);
  assert.equal(verify(dir, manifest, digest(manifest)), 1);
  assert.throws(() => verify(dir, manifest, "0".repeat(64)), /digest/);
  for (const p of ["../other", "/tmp", "alias", "alias/x", "a\nfile"]) assert.throws(() => freeze(dir, [p]));
  assert.throws(() => freeze(dir, ["a file", "a file"]));
  writeFileSync(join(dir, "a file"), "changed");
  assert.throws(() => verify(dir, manifest, digest(manifest)), /mismatch/);
});

test("rejects a fabricated citation even if it is copied into every summary", (t) => {
  const dir = folder(t);
  sample(dir, {
    change({ receipt, line, step }) {
      const { result } = receipt.wakes[0];
      result.evidence.push("unseen");
      result.decision.evidence.push("unseen");
      step.decision.evidence.push("unseen");
      line.call.arguments = JSON.stringify(result.decision);
    },
  });
  assert.throws(() => loadRun(dir), /citation/);
});

test("rejects a response claiming a minute of work inside a 55 ms wake", (t) => {
  const dir = folder(t);
  sample(dir, {
    change({ receipt, line, step }) {
      line.elapsed = 60000;
      receipt.trial.attempts[1].modelMs = 60000;
      step.attempt.modelMs = 60000;
    },
  });
  assert.throws(() => loadRun(dir), /Usage/);
});

test("a follow-up requires the right parent receipt, trace and prior state", (t) => {
  const parent = folder(t),
    child = folder(t);
  mkdirSync(join(parent, "work"));
  const save = (root, receipt) => {
    const data = JSON.stringify(receipt);
    writeFileSync(join(root, "receipt.json"), data);
    return digest(data);
  };
  function single(root, now, version) {
    sample(root, { now });
    const {
      pin,
      trace,
      wakes: [{ result }],
    } = JSON.parse(readFileSync(join(root, "receipt.json")));
    result.state = { version };
    writeFileSync(join(parent, "work/work-" + version + ".json"), JSON.stringify(result.state));
    return { pin, trace, now, which: "sample", n: 1, elapsed: 55, tokens: 30, result };
  }
  const earlier = single(parent, "2027-01-03T10:00:00.000Z", 2);
  earlier.parentPin = "";
  const later = single(child, "2027-01-03T11:00:00.000Z", 4);
  later.parentPin = save(parent, earlier);
  save(child, later);
  assert.throws(() => loadRun(child), /parent/);
  assert.equal(loadRun(child, later.pin, parent).id, "sample");
  writeFileSync(join(parent, "trace.jsonl"), "{}");
  assert.throws(() => loadRun(child, later.pin, parent), /trace digest/);
  save(parent, {});
  assert.throws(() => loadRun(child, later.pin, parent), /digest/);
});

test("rejects invalid decision contracts even if all copies agree", (t) => {
  for (const patch of [
    { outcome: "wait" },
    { channel: "visible" },
    { note: " " },
    { extra: "review metadata" },
    { revisit: "later" },
  ]) {
    const dir = folder(t);
    sample(dir, {
      change({ receipt, line, step }) {
        Object.assign(receipt.wakes[0].result.decision, patch);
        Object.assign(step.decision, patch);
        line.call.arguments = JSON.stringify(step.decision);
      },
    });
    assert.throws(() => loadRun(dir));
  }
});

test("rejects unreported extra input even with correct hashes", (t) => {
  const dir = folder(t);
  sample(dir, {
    change({ line }) {
      const body = JSON.parse(line.body);
      body.input[0].content.push({ type: "input_text", text: "other" });
      line.body = JSON.stringify(body);
      line.requestHash = digest(line.body);
    },
  });
  assert.throws(() => loadRun(dir), /history/);
});

const piLimits = { contextWindow: 102400, maxTokens: 32768 };

function piRecording(t, patch = {}) {
  const dir = folder(t);
  const { limits = piLimits, model = "qwen4-pi", max = 32768, input = 1400, output = 573, reasoning = 283 } = patch;
  const pin = sample(dir, {
    change({ receipt, line, step }) {
      if (limits !== null) {
        receipt.modelLimits = limits;
        receipt.usage = { input, output, reasoning };
      }
      line.body = JSON.stringify({ ...JSON.parse(line.body), model, max_output_tokens: max });
      line.requestHash = digest(line.body);
      Object.assign(line, { input, output, reasoning });
      receipt.wakes[0].result.tokens = input + output;
      for (const attempt of [step.attempt, receipt.trial.attempts[1]]) {
        Object.assign(attempt, { inputTokens: input, outputTokens: output });
      }
    },
  });
  return () => loadRun(dir, pin);
}

test("records Pi usage even when a completed call has more than 256 non-reasoning tokens", (t) => {
  const [exchange] = piRecording(t)().attempts[1].exchanges;
  assert.equal(exchange.output, 573);
  assert.equal(exchange.reasoning, 283);
});

test("checks Pi model boundaries per request and rejects missing or mismatched profiles", (t) => {
  const maximum = piRecording(t, { input: 69632, output: 32768 });
  assert.equal(maximum().attempts[1].exchanges[0].output, 32768);
  for (const patch of [
    { input: 69633, output: 32768 },
    { output: 32769 },
    { reasoning: 573 },
    { reasoning: -1 },
    { model: "toy" },
    { max: 1536 },
    { limits: { ...piLimits, maxTokens: 32769 } },
    { limits: { ...piLimits, contextWindow: 102401 } },
    { limits: null, output: 100, reasoning: 10 },
    { limits: null, max: 1536 },
    { limits: null, max: 1536, output: 1537, reasoning: 1400 },
  ]) assert.throws(piRecording(t, patch), /usage|profile/);
});

function continuation(t, limits, tokens = 10) {
  const dir = folder(t);
  sample(dir);
  const get = (name) => readFileSync(join(dir, name), "utf8");
  const write = (name, data) => writeFileSync(join(dir, name), data);
  const receipt = JSON.parse(get("receipt.json"));
  const [start, first] = get("trace.jsonl").trim().split("\n").map(JSON.parse);
  const second = structuredClone(first);
  const request = JSON.parse(first.body);
  if (limits) {
    receipt.modelLimits = limits;
    receipt.usage = { input: 2 * tokens, output: 40, reasoning: 0 };
    Object.assign(request, { model: "qwen4-pi", max_output_tokens: limits.maxTokens });
  }
  first.input = second.input = tokens;
  request.tools.push({ name: "search" });
  first.body = JSON.stringify(request);
  start.hash = first.requestHash = digest(first.body);
  first.call = { name: "search", call_id: "search-one", arguments: JSON.stringify({ query: "example" }) };
  request.input.push(
    { type: "function_call", ...first.call },
    { type: "function_call_output", call_id: first.call.call_id, output: JSON.stringify({ evidence: [] }) },
  );
  second.n = 2;
  const step = { ...receipt.trial.attempts[1], inputTokens: 2 * tokens, outputTokens: 40, elapsedMs: 110, modelMs: 100 };
  receipt.trial.attempts[1] = step;
  receipt.wakes[0].n = 2;
  receipt.wakes[0].result.tokens = step.inputTokens + step.outputTokens;
  const prefix = get("steps.jsonl").split("\n")[0];
  write(
    "steps.jsonl",
    prefix + "\n" + JSON.stringify({ attempt: step, decision: receipt.wakes[0].result.decision }) + "\n",
  );
  function bind() {
    second.body = JSON.stringify(request);
    second.requestHash = digest(second.body);
    const trace =
      [start, first, { attempt: 2, hash: second.requestHash }, second].map((x) => JSON.stringify(x)).join("\n") +
      "\n";
    receipt.trace = digest(trace);
    write("trace.jsonl", trace);
    write("receipt.json", JSON.stringify(receipt));
  }
  bind();
  return { dir, request, receipt, bind };
}

test("continuations link the observed output to the actual tool call", (t) => {
  const { dir, request, bind } = continuation(t);
  assert.equal(loadRun(dir).attempts[1].exchanges.length, 2);
  request.input.at(-1).call_id = "unrelated";
  bind();
  assert.throws(() => loadRun(dir), /continuation/);
});

test("Pi reports aggregate usage across requests and requires an unchanged profile", (t) => {
  const { dir, request, receipt, bind } = continuation(t, piLimits, 60000);
  assert.equal(loadRun(dir).attempts[1].exchanges.length, 2);
  receipt.wakes[0].result.tokens++;
  bind();
  assert.throws(() => loadRun(dir), /Usage totals/);
  receipt.wakes[0].result.tokens--;
  request.max_output_tokens = 1536;
  bind();
  assert.throws(() => loadRun(dir), /profile/);
  const legacy = continuation(t, undefined, 60000);
  assert.throws(() => loadRun(legacy.dir), /Usage totals/);
});

test("Pi run totals detect a change to reasoning alone", (t) => {
  const { dir, receipt, bind } = continuation(t, piLimits);
  assert.equal(loadRun(dir).attempts[1].exchanges.length, 2);
  receipt.usage.reasoning++;
  bind();
  assert.throws(() => loadRun(dir), /Usage totals/);
  delete receipt.usage;
  bind();
  assert.throws(() => loadRun(dir), /Usage totals/);
});

test("timer wakes cannot be the sole evidence of a proposal", (t) => {
  const dir = folder(t);
  sample(dir, { outcome: "suggest", triggerId: "review:2" });
  assert.throws(() => loadRun(dir), /timer/i);
});

test("visible decisions respect the recorded Pi protocol's local quiet hours", (t) => {
  const dir = folder(t);
  const fields = { outcome: "suggest", channel: "visible" };
  sample(dir, { ...fields, now: "2027-01-03T21:00:00.000Z" });
  assert.throws(() => loadRun(dir), /quiet hours/);
  sample(dir, { ...fields, now: "2027-01-03T20:59:00.000Z" });
  assert.equal(loadRun(dir).attempts.at(-1).decision.channel, "visible");
});
