/**
 * Local measurement of process startup, peak memory and operation latency on a
 * seeded fixture. Not a CI job and not the task-outcome report in src/core/baseline.
 *
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/bench/run.ts [--runs 10] [--repeats 30] [--seed 1] [--segments 40] [--out results.md]
 *
 * Every root is created by this tool in the OS temp dir and removed at the end.
 */
import { execFile, spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { build } from "esbuild";

import type { BenchOp, ChildResult } from "./child.ts";
import { createBenchRoot, eventsForSegments, writeHistoryFixture, writeRunEventsFixture } from "./fixture.ts";
import type { HistoryFixtureSpec } from "./fixture.ts";
import { median, percentile } from "./stats.ts";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const bundleDir = path.join(repoRoot, "tmp", "bench-bundle");
const childJs = path.join(bundleDir, "child.js");

/**
 * Bundle the measured code the way scripts/build-server.mjs does, so the bench runs on any
 * Node 20+ without type-stripping flags (Node 26 rejects --experimental-transform-types,
 * which src/ needs for parameter properties).
 */
async function buildBundle(): Promise<void> {
  await rm(bundleDir, { recursive: true, force: true });
  await build({
    entryPoints: { child: path.join(here, "child.ts"), server: path.join(repoRoot, "src", "server", "index.ts") },
    bundle: true, splitting: true, format: "esm", platform: "node", target: "node20",
    packages: "external", outdir: bundleDir, logLevel: "silent"
  });
}

interface Options { runs: number; repeats: number; seed: number; segments: number; out?: string }
interface Row { label: string; n: number; medianMs: number; p95Ms: number; rssMb?: number }

function parseArgs(argv: string[]): Options {
  const options: Options = { runs: 10, repeats: 30, seed: 1, segments: 40 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1] ?? "";
    if (key === "--out") options.out = path.resolve(value);
    else if (key === "--runs") options.runs = Number(value);
    else if (key === "--repeats") options.repeats = Number(value);
    else if (key === "--seed") options.seed = Number(value);
    else if (key === "--segments") options.segments = Number(value);
    else throw new Error(`Unknown argument: ${key}`);
  }
  for (const n of [options.runs, options.repeats, options.seed, options.segments]) {
    if (!Number.isInteger(n) || n < 0) throw new Error("Numeric options must be non-negative integers.");
  }
  if (options.runs < 1) throw new Error("--runs must be at least 1.");
  return options;
}

/** Minimal env for measured processes: no operator HARNESS_ROOT or tokens leak in. */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env["PATH"] ?? "", HOME: os.homedir(), TMPDIR: os.tmpdir(), HARNESS_ROOT: "", ...extra };
}

const created: string[] = [];
async function newRoot(): Promise<string> {
  const root = await createBenchRoot();
  created.push(root);
  return root;
}

async function runChild(op: BenchOp, root: string, repeats: number): Promise<ChildResult> {
  const { stdout } = await execFileAsync(process.execPath, [childJs, op, root, String(repeats)], {
    cwd: repoRoot,
    env: childEnv(),
    maxBuffer: 1 << 20
  });
  return JSON.parse(stdout.trim()) as ChildResult;
}

async function seedTasks(root: string, count: number): Promise<void> {
  await execFileAsync(process.execPath, [childJs, "seed-tasks", root, String(count)], { cwd: repoRoot, env: childEnv() });
}

interface Scenario {
  label: string;
  op: BenchOp;
  prepare: (root: string) => Promise<void>;
  /** Prime the index in a throwaway process first, so the measured process starts with a fresh index. */
  primed: boolean;
}

function historyScenario(label: string, op: BenchOp, spec: HistoryFixtureSpec, primed: boolean): Scenario {
  return { label, op, primed, prepare: async (root) => { if (spec.events) await writeHistoryFixture(root, spec); } };
}

function scenarios(options: Options): Scenario[] {
  const { seed } = options;
  const tied: HistoryFixtureSpec = { seed, events: 2000, tieGroupSize: 10, nonAsciiShare: 0.2, caseVariantTieIds: true };
  const multi: HistoryFixtureSpec = { seed, events: eventsForSegments(options.segments), tieGroupSize: 1, nonAsciiShare: 0.1 };
  const empty: HistoryFixtureSpec = { seed, events: 0, tieGroupSize: 1, nonAsciiShare: 0 };
  const list: Array<[string, HistoryFixtureSpec]> = [
    ["history empty", empty],
    ["history tied (2000 events, 10 per time)", tied],
    [`history multi-segment (${multi.events} events)`, multi]
  ];
  const rows: Scenario[] = [];
  for (const [label, spec] of list) {
    rows.push(historyScenario(`${label}, no index`, "history-list", spec, false));
    rows.push(historyScenario(`${label}, index built`, "history-list", spec, true));
  }
  rows.push(historyScenario(`history multi-segment, 16-segment scan, index built`, "history-scan", multi, true));
  rows.push({ label: "task list (200 tasks)", op: "tasks-list", primed: false, prepare: (root) => seedTasks(root, 200) });
  rows.push({ label: "run events read (20000 lines)", op: "run-events", primed: false, prepare: (root) => writeRunEventsFixture(root, "run-bench", 20000, seed) });
  return rows;
}

async function measureScenario(s: Scenario, options: Options): Promise<{ cold: Row; warm: Row }> {
  const first: number[] = [];
  const repeat: number[] = [];
  const rss: number[] = [];
  for (let run = 0; run < options.runs; run++) {
    const root = await newRoot();
    await s.prepare(root);
    if (s.primed) await runChild(s.op, root, 0);
    const result = await runChild(s.op, root, options.repeats);
    first.push(result.firstMs);
    repeat.push(...result.repeatMs);
    rss.push(result.maxRssKb / 1024);
    await rm(root, { recursive: true, force: true });
  }
  return {
    cold: { label: s.label, n: first.length, medianMs: median(first), p95Ms: percentile(first, 95), rssMb: median(rss) },
    warm: { label: s.label, n: repeat.length, medianMs: median(repeat), p95Ms: percentile(repeat, 95) }
  };
}

async function measureWall(args: string[], runs: number): Promise<number[]> {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await execFileAsync(process.execPath, args, { cwd: repoRoot, env: childEnv() });
    samples.push(performance.now() - start);
  }
  return samples;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Peak RSS in MB from `/usr/bin/time` output (macOS `-l` reports bytes, Linux `-v` reports KB). */
export function parseTimeRssMb(stderr: string): number {
  const mac = /(\d+)\s+maximum resident set size/.exec(stderr);
  if (mac) return Number(mac[1]) / 2 ** 20;
  const linux = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(stderr);
  return linux ? Number(linux[1]) / 1024 : Number.NaN;
}

async function readServerPid(root: string, tries = 40): Promise<number> {
  for (let i = 0; i < tries; i++) {
    try {
      const info = JSON.parse(await readFile(path.join(root, "data", "state", "server.json"), "utf8")) as { pid?: number };
      if (typeof info.pid === "number") return info.pid;
    } catch { /* not written yet */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("server.json with a pid did not appear");
}

/** Spawn the real server on an owned root under /usr/bin/time; time until its "running at" line; peak RSS at exit. */
async function measureServerStart(runs: number): Promise<{ ready: number[]; rss: number[] }> {
  const ready: number[] = [];
  const rss: number[] = [];
  const timeFlag = process.platform === "darwin" ? "-l" : "-v";
  for (let i = 0; i < runs; i++) {
    const root = await newRoot();
    const port = await freePort();
    const start = performance.now();
    const child = spawn("/usr/bin/time", [timeFlag, process.execPath, path.join(bundleDir, "server.js")], {
      cwd: repoRoot,
      // HARNESS_DETECT_HOME keeps agent detection out of the operator's real home directory.
      env: childEnv({ HARNESS_ROOT: root, HARNESS_DETECT_HOME: root, PORT: String(port), HARNESS_AUTONOMY: "0" }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    let elapsed: number;
    try {
      elapsed = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("server did not start within 60 s")), 60_000);
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("Mission Control running at")) { clearTimeout(timer); resolve(performance.now() - start); }
        });
        void exited.then(() => { clearTimeout(timer); reject(new Error(`server exited early: ${stderr.slice(-300)}`)); });
      });
      process.kill(await readServerPid(root), "SIGTERM");
      await exited;
    } finally {
      // After a timeout or early failure the server may still run, and killing /usr/bin/time
      // does not stop its child. Kill the pid recorded in server.json too.
      if (child.exitCode === null && child.signalCode === null) {
        const pid = await readServerPid(root, 1).catch(() => undefined);
        if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
        child.kill("SIGKILL");
        await exited;
      }
    }
    ready.push(elapsed);
    rss.push(parseTimeRssMb(stderr));
    await rm(root, { recursive: true, force: true });
  }
  return { ready, rss };
}

const fmt = (n: number): string => (Number.isNaN(n) ? "-" : n < 10 ? n.toFixed(2) : n.toFixed(1));
function table(title: string, head: string[], rows: string[][]): string {
  return [`### ${title}`, "", `| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`), ""].join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const out: string[] = [];
  try {
    await buildBundle();
    const startupRoot = await newRoot();
    const bare = await measureWall(["-e", ""], options.runs);
    const imp = await measureWall([childJs, "import", startupRoot, "0"], options.runs);
    const impRss = (await Promise.all(Array.from({ length: options.runs }, () => runChild("import", startupRoot, 0)))).map((r) => r.maxRssKb / 1024);
    const server = await measureServerStart(Math.max(3, Math.floor(options.runs / 2)));
    out.push(table("Process startup", ["case", "n", "median ms", "p95 ms", "peak RSS MB"], [
      ["node, empty script", String(bare.length), fmt(median(bare)), fmt(percentile(bare, 95)), "-"],
      ["node + core history/tasks/runs imports", String(imp.length), fmt(median(imp)), fmt(percentile(imp, 95)), fmt(median(impRss))],
      ["server: spawn to \"running at\" line (autonomy off)", String(server.ready.length), fmt(median(server.ready)), fmt(percentile(server.ready, 95)), fmt(median(server.rss))]
    ]));
    const cold: string[][] = [];
    const warm: string[][] = [];
    for (const scenario of scenarios(options)) {
      const { cold: c, warm: w } = await measureScenario(scenario, options);
      cold.push([c.label, String(c.n), fmt(c.medianMs), fmt(c.p95Ms), fmt(c.rssMb ?? Number.NaN)]);
      // A process that built its own index has the same repeat cost as a primed one; list it once.
      if (scenario.primed || scenario.op !== "history-list") warm.push([w.label, String(w.n), fmt(w.medianMs), fmt(w.p95Ms)]);
    }
    out.push(table("Latency, first call in a new process (cold)", ["operation", "n", "median ms", "p95 ms", "peak RSS MB"], cold));
    out.push(table("Latency, repeat calls in one process (warm)", ["operation", "n", "median ms", "p95 ms"], warm));
  } finally {
    await rm(bundleDir, { recursive: true, force: true });
    await Promise.all(created.map((root) => rm(root, { recursive: true, force: true })));
  }
  const header = `Machine: ${os.type()} ${os.release()} ${os.arch()}, ${os.cpus()[0]?.model ?? "cpu"} x${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB, node ${process.version}. runs=${options.runs} repeats=${options.repeats} seed=${options.seed} segments=${options.segments}\n`;
  const text = `${header}\n${out.join("\n")}`;
  process.stdout.write(`${text}\n`);
  if (options.out) await writeFile(options.out, `${text}\n`, "utf8");
}

if (process.argv[1]?.endsWith("run.ts")) await main();
