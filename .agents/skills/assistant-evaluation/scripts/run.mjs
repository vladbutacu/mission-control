import { writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { loadRun } from "../../evidence-verification/scripts/run.mjs";
import { readFile, requireCheck as check } from "../../evidence-verification/scripts/manifest.mjs";
import { renderReport } from "./report.mjs";

const usage =
  "Usage: --case DIRECTORY [--offline] [--parent DIRECTORY] [--pin SHA256] [--compare DIRECTORY [--compare-parent DIRECTORY]] [--report FILE [--review FILE]] [--blind FILE] [--through STEP] [--checkpoint FILE] [--resume FILE] [--first]";

function options() {
  const values = {};
  const strings = [
    "case",
    "pin",
    "compare",
    "report",
    "review",
    "blind",
    "checkpoint",
    "resume",
    "through",
    "parent",
    "compare-parent",
  ];
  const { tokens } = parseArgs({
    tokens: true,
    options: {
      ...Object.fromEntries(strings.map((name) => [name, { type: "string" }])),
      offline: { type: "boolean" },
      first: { type: "boolean" },
    },
  });
  for (const token of tokens) {
    check(token.kind === "option" && !Object.hasOwn(values, token.name), usage);
    values[token.name] = token.value ?? true;
    check(values[token.name], usage);
  }
  check(
    values.case &&
      (!values["compare-parent"] || values.compare) &&
      (!values.review || values.report) &&
      (!values.through || /^[1-9][0-9]{0,3}$/.test(values.through)),
    usage,
  );
  return values;
}

function readSmall(file) {
  return readFile(dirname(file), basename(file), 128 * 1024).toString("utf8");
}

function summary({ id, strategy, pin, attempts }) {
  const traffic = attempts.flatMap((a) => a.exchanges);
  const sum = (field) => traffic.reduce((n, item) => n + item[field], 0);
  const counts = (outcome) => attempts.filter((a) => a.decision?.outcome === outcome).length;
  return {
    id,
    strategy,
    pin,
    steps: attempts.length,
    skipped: attempts.filter((a) => !a.exchanges.length).length,
    requests: traffic.length,
    tokens: sum("input") + sum("output"),
    modelMs: sum("elapsed"),
    quiet: counts("quiet"),
    suggestions: counts("suggest"),
    questions: counts("ask"),
    waits: counts("wait"),
    withdrawals: counts("withdraw"),
    visibleRequests: attempts.filter((a) => a.decision?.channel === "visible").length,
  };
}

function context(a) {
  if (!a.exchanges.length) return null;
  const { input } = JSON.parse(a.exchanges[0].body);
  return JSON.parse(input[0].content[0].text);
}

function comparable(run, other) {
  check(
    run.id === other.id && run.attempts.length === other.attempts.length,
    "Different cases or timeline lengths",
  );
  for (const [i, a] of run.attempts.entries()) {
    const b = other.attempts[i];
    check(
      a.now === b.now && a.trigger === b.trigger && isDeepStrictEqual(context(a), context(b)),
      "Different initial evidence or wake at step " + (i + 1),
    );
  }
}

function blindPacket(run) {
  return run.attempts.map((a) => {
    const last = a.exchanges.at(-1);
    const outputs = last
      ? JSON.parse(last.body)
          .input.filter((item) => item.type === "function_call_output")
          .map((item) => item.output)
      : [];
    return { now: a.now, trigger: a.trigger, context: context(a), outputs, decision: a.decision };
  });
}

function save(file, content) {
  writeFileSync(file, content, { flag: "wx", mode: 0o600 });
}

function replay(run, opts, start) {
  const spoken = run.attempts.findIndex((a) => ["ask", "suggest"].includes(a.decision?.outcome));
  const size = opts.first && spoken >= 0 ? spoken + 1 : run.attempts.length;
  const end = opts.through ? Number(opts.through) : size;
  check(start < end && end <= size, "No remaining steps or invalid replay boundary");
  return { ...run, offset: start, attempts: run.attempts.slice(start, end) };
}

function main(opts) {
  const source = loadRun(opts.case, opts.pin, opts.parent);
  const other = opts.compare && loadRun(opts.compare, undefined, opts["compare-parent"]);
  if (other) comparable(source, other);
  const identity = { version: 1, digest: source.fingerprint, first: !!opts.first };
  if (other) identity.comparison = other.fingerprint;
  let start = 0;
  if (opts.resume) {
    const { through, ...saved } = JSON.parse(readSmall(opts.resume));
    check(
      isDeepStrictEqual(saved, identity) && Number.isSafeInteger(through) && through > 0,
      "Run or options changed since checkpoint",
    );
    start = through;
  }
  const run = replay(source, opts, start);
  const through = start + run.attempts.length;
  const result = { ...summary(run), from: start + 1, through, expectedPinSupplied: !!opts.pin };
  if (other) result.comparison = summary(replay(other, opts, start));
  if (opts.review) run.review = readSmall(opts.review);
  if (opts.report) save(opts.report, renderReport(run));
  if (opts.blind) save(opts.blind, JSON.stringify(blindPacket(run), null, 2) + "\n");
  if (opts.checkpoint) save(opts.checkpoint, JSON.stringify({ ...identity, through }) + "\n");
  console.log(JSON.stringify(result, null, 2));
}

try {
  main(options());
} catch (error) {
  console.error(error instanceof SyntaxError ? "Malformed checkpoint or recorded JSON" : error.message);
  process.exitCode = error.message === usage || error.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
}
