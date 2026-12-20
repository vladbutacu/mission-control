import { isDeepStrictEqual as same } from "node:util";
import { digest, isDigest, readFile, requireCheck as check } from "./manifest.mjs";

const string = (value) => typeof value === "string" && value.length > 0;
const count = (n) => Number.isSafeInteger(n) && n > 0;
const duration = (n) => Number.isFinite(n) && n >= 0 && n <= 60000;

function json(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw Error("Malformed evidence JSON");
  }
}

function lines(bytes, max) {
  const values = bytes.toString().trimEnd().split("\n");
  check(values.length <= max, "Too many evidence records");
  return values.map(json);
}

const amsterdam = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Amsterdam",
  year: "numeric", month: "2-digit", day: "2-digit", hourCycle: "h23",
  hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset",
});

function matchesClock(context, utc) {
  if (context?.now === utc) return context.zone === undefined || context.zone === "Europe/Amsterdam";
  if (context?.zone !== "Europe/Amsterdam" || !string(context.now) || Date.parse(context.now) !== Date.parse(utc)) return false;
  const parts = Object.fromEntries(amsterdam.formatToParts(new Date(utc)).map(({ type, value }) => [type, value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}:${parts.second}${utc.slice(19, 23)}`;
  return context.now === `${date}T${time}${parts.timeZoneName.slice(3)}`;
}

const piLimits = { contextWindow: 102400, maxTokens: 32768 };

function exchange(start, item, n, now, prior, ids, limits) {
  check(
    start?.attempt === n &&
      item?.n === n &&
      isDigest(start.hash) &&
      start.hash === item.requestHash &&
      string(item.body) &&
      Buffer.byteLength(item.body) <= 65536 &&
      digest(item.body) === item.requestHash &&
      isDigest(item.responseHash),
    "Broken request or trace sequence",
  );
  check(
    item.sent === true && item.peerVerified === true && item.modelVerified === true && item.status === "completed",
    "Missing transport verification or incomplete response",
  );
  const { input, ...settings } = json(item.body);
  if (limits) {
    check(settings.model === "qwen4-pi" && settings.max_output_tokens === limits.maxTokens, "Model profile mismatch");
  } else {
    check(settings.max_output_tokens === undefined || settings.max_output_tokens === 1536, "Missing model profile");
  }
  check(
    count(item.input) &&
      count(item.output) &&
      Number.isInteger(item.reasoning) &&
      item.reasoning >= 0 &&
      item.reasoning <= item.output &&
      (limits
        ? item.output <= limits.maxTokens && item.input + item.output <= limits.contextWindow && item.reasoning < item.output
        : item.output <= 1536 && item.output - item.reasoning <= 256) &&
      duration(item.elapsed),
    "Invalid usage or latency",
  );
  const c = item.call;
  check(
    string(settings.model) &&
      settings.store === false &&
      settings.stream === false &&
      settings.parallel_tool_calls === false &&
      Array.isArray(settings.tools) &&
      string(c?.name) &&
      settings.tools.some((t) => t.name === c.name) &&
      string(c.arguments) &&
      string(c.call_id) &&
      !ids.has(c.call_id),
    "Unregistered or duplicate call",
  );
  ids.add(c.call_id);
  const args = json(c.arguments);
  check(args && typeof args === "object" && !Array.isArray(args), "Invalid call arguments");
  check(
    Array.isArray(input) &&
      input.length === 2 * n - 1 &&
      input[0]?.role === "user" &&
      Array.isArray(input[0].content) &&
      input[0].content.length === 1 &&
      input[0].content[0]?.type === "input_text" &&
      matchesClock(json(input[0].content[0].text), now),
    "Wrong request time or history",
  );
  if (prior) {
    const link = input.at(-2);
    const output = input.at(-1);
    check(
      same(prior.settings, settings) &&
        same(prior.input, input.slice(0, -2)) &&
        link.type === "function_call" &&
        link.call_id === prior.call.call_id &&
        link.name === prior.call.name &&
        link.arguments === prior.call.arguments &&
        output.type === "function_call_output" &&
        output.call_id === link.call_id &&
        string(output.output) &&
        link.name !== "finish",
      "Broken stateless continuation",
    );
  }
  return { input, settings, call: c, args };
}

function citations(input, decision) {
  const context = json(input[0].content[0].text);
  const trigger = context.trigger?.id;
  const seen = new Set([trigger]);
  const add = (rows) => {
    check(Array.isArray(rows), "Invalid evidence list");
    for (const record of rows) {
      check(string(record.id), "Missing evidence ID");
      seen.add(record.id);
    }
  };
  add(context.related?.evidence ?? []);
  for (let i = 1; i < input.length; i += 2) {
    const call = input[i];
    const output = json(input[i + 1].output);
    if (call.name === "search") add(output.evidence);
    else
      check(
        call.name === "read" && seen.has(output.id) && output.id === json(call.arguments).id,
        "Read does not match visible evidence",
      );
  }
  check(
    string(trigger) &&
      decision.evidence.includes(trigger) &&
      new Set(decision.evidence).size === decision.evidence.length &&
      decision.evidence.every((id) => seen.has(id)),
    "Invalid citation",
  );
  if (trigger.startsWith("review:") && ["ask", "suggest", "withdraw"].includes(decision.outcome)) {
    check(decision.evidence.length > 1, "A timer alone cannot support a decision");
  }
}

function verifyWake(dir, wake, attempt, next, single, limits) {
  const { now, n, result } = wake;
  check(
    now === attempt.now && count(n) && n <= 4 && duration(attempt.elapsedMs),
    "Invalid wake time or call budget",
  );
  const exchanges = [];
  let prior;
  const ids = new Set();
  for (let i = 1; i <= n; i++) {
    const start = next(),
      item = next();
    prior = exchange(start, item, i, now, prior, ids, limits);
    exchanges.push(item);
  }
  const total = (field) => exchanges.reduce((sum, item) => sum + item[field], 0);
  const tokens = total("input") + total("output");
  check(
    result.tokens === tokens &&
      (limits !== undefined || tokens <= 102400) &&
      total("elapsed") <= Math.min(60000, attempt.elapsedMs + n) &&
      (single
        ? wake.tokens === tokens
        : attempt.inputTokens === total("input") &&
          attempt.outputTokens === total("output") &&
          attempt.modelMs === total("elapsed")),
    "Usage totals disagree",
  );
  const decision = result.decision;
  check(
    prior.call.name === "finish" &&
      same(prior.args, decision) &&
      string(decision.note) &&
      ["quiet", "wait", "suggest", "ask", "withdraw"].includes(decision.outcome) &&
      ["inbox", "visible"].includes(decision.channel) &&
      Array.isArray(decision.evidence) &&
      decision.evidence.length > 0 &&
      Array.isArray(result.evidence) &&
      decision.evidence.every((id) => string(id) && result.evidence.includes(id)),
    "Decision or evidence mismatch",
  );
  const speaks = ["suggest", "ask"].includes(decision.outcome);
  check(
    decision.note.trim() &&
      Object.keys(decision).every((key) => ["note", "channel", "evidence", "outcome", "revisit"].includes(key)) &&
      (decision.channel !== "visible" || speaks),
    "Invalid decision fields or channel",
  );
  if (decision.channel === "visible") {
    const clock = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Amsterdam",
      hour: "2-digit",
      hourCycle: "h23",
    });
    const hour = Number(clock.format(new Date(now)));
    check(hour >= 8 && hour < 22, "Visible channel during quiet hours");
  }
  if (decision.outcome === "wait") {
    check(
      string(decision.revisit) &&
        Date.parse(decision.revisit) > Date.parse(now) &&
        new Date(decision.revisit).toISOString() === decision.revisit.replace(/(T\d\d:\d\d:\d\d)Z$/, "$1.000Z"),
      "Invalid wait time",
    );
  } else check(decision.revisit === undefined, "Unexpected revisit");
  citations(prior.input, decision);
  if (!single) {
    check(
      !attempt.error &&
        (speaks
          ? attempt.proposal?.action === decision.note &&
            attempt.proposal.channel === decision.channel &&
            Date.parse(attempt.presentedAt) === Date.parse(now) + Math.ceil(attempt.elapsedMs)
          : !attempt.proposal && !attempt.presentedAt),
      "Proposal or presentation mismatch",
    );
  }
  if (result.state) {
    const version = result.state.version;
    check(
      count(version) && same(result.state, json(readFile(dir, "work/work-" + version + ".json", 1024 * 1024))),
      "Saved state mismatch",
    );
  }
  return { decision, exchanges };
}

export function loadRun(dir, pin, parent) {
  const raw = readFile(dir, "receipt.json");
  const receipt = json(raw);
  const { modelLimits } = receipt;
  check(modelLimits === undefined || same(modelLimits, piLimits), "Unexpected model profile");
  check(isDigest(receipt.pin) && (pin === undefined || pin === receipt.pin), "Program pin mismatch");
  const trace = readFile(dir, "trace.jsonl");
  check(digest(trace) === receipt.trace, "Recorded trace digest mismatch");
  const records = lines(trace, 8192);
  const single = receipt.trial === undefined;
  if ((receipt.parentPin !== undefined && receipt.parentPin !== "") || parent !== undefined) {
    check(single && parent && isDigest(receipt.parentPin), "Expected the matching parent directory and pin");
    const data = readFile(parent, "receipt.json");
    check(digest(data) === receipt.parentPin, "Parent receipt digest mismatch");
    const previous = json(data);
    check(
      (previous.parentPin === undefined || previous.parentPin === "") &&
        count(previous.result?.state?.version) &&
        receipt.result?.state?.version > previous.result.state.version,
      "Expected one parent with a prior state",
    );
    loadRun(parent, receipt.pin);
    check(
      previous.pin === receipt.pin && same(previous.modelLimits, modelLimits) && Date.parse(previous.now) < Date.parse(receipt.now),
      "Expected an earlier parent with the same program pin",
    );
  }
  const trial = single
    ? {
        id: receipt.which,
        strategy: "single",
        attempts: [
          {
            now: receipt.now,
            trigger: receipt.result?.evidence?.[0]?.startsWith?.("review:") ? "tick" : "event",
            elapsedMs: receipt.elapsed,
          },
        ],
      }
    : receipt.trial;
  const wakes = single ? [receipt] : receipt.wakes;
  check(
    string(trial.id) &&
      string(trial.strategy) &&
      Array.isArray(wakes) &&
      Array.isArray(trial.attempts) &&
      count(trial.attempts.length) &&
      trial.attempts.length <= 1024,
    "Invalid trial or attempt count",
  );
  const steps = trial.mode === "continuous" ? lines(readFile(dir, "steps.jsonl"), 1024) : undefined;
  check(!steps || steps.length === trial.attempts.length, "Step count mismatch");
  let previous = -Infinity,
    w = 0,
    cursor = 0;
  const attempts = trial.attempts.map((a, i) => {
    const time = Date.parse(a.now);
    check(
      Number.isFinite(time) &&
        time >= previous &&
        new Date(time).toISOString() === a.now &&
        ["event", "tick"].includes(a.trigger),
      "Invalid timeline chronology",
    );
    previous = time;
    const step = steps?.[i];
    check(!steps || same(step?.attempt, a), "Step mismatch");
    let record = { exchanges: [] };
    if (single || a.inputTokens !== 0) {
      check(w < wakes.length, "Missing wake");
      record = verifyWake(parent ?? dir, wakes[w++], a, () => records[cursor++], single, modelLimits);
    } else {
      check(
        a.trigger === "tick" &&
          a.outputTokens === 0 &&
          !a.proposal &&
          !a.presentedAt &&
          !a.error &&
          duration(a.elapsedMs),
        "Invalid skipped tick",
      );
    }
    check(!steps || same(step.decision, record.decision), "Step decision mismatch");
    check(steps || !a.proposal || i === trial.attempts.length - 1, "Continued after first proposal");
    return { now: a.now, trigger: a.trigger, ...record };
  });
  check(cursor === records.length && w === wakes.length, "Unused exchanges or wakes");
  if (modelLimits) {
    const usage = { input: 0, output: 0, reasoning: 0 };
    for (const { exchanges } of attempts) {
      for (const exchange of exchanges) {
        usage.input += exchange.input;
        usage.output += exchange.output;
        usage.reasoning += exchange.reasoning;
      }
    }
    check(same(receipt.usage, usage), "Usage totals disagree");
  }
  return { id: trial.id, strategy: trial.strategy, pin: receipt.pin, fingerprint: digest(raw), attempts };
}
