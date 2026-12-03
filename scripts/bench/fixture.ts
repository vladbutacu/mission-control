/**
 * Seeded fixtures for scripts/bench. Every root the bench touches is created
 * here, carries a marker file, and is checked again before any read or write.
 * The bench never reads HARNESS_ROOT and never opens the operator's real state.
 */
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_HARNESS_ROOT, ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";

export const SEGMENT_SIZE = 256;
export const BENCH_ROOT_PREFIX = "mc-bench-";
export const BENCH_MARKER = ".mc-bench-root";
const MARKER_MAGIC = "mission-control scripts/bench disposable root v1";

export interface HistoryFixtureSpec {
  /** PRNG seed. Same spec, same bytes. */
  seed: number;
  /** Number of events. Use `eventsForSegments` to size by segment count. */
  events: number;
  /** Events that share one eventTime. 1 means no ties. */
  tieGroupSize: number;
  /** Share (0..1) of ids that contain non-ASCII letters or mixed case. */
  nonAsciiShare: number;
  /**
   * Inside a tie group, ids differ only by case or accent (a, B, b, A, ...).
   * This is the input where localeCompare order and code-unit order disagree.
   */
  caseVariantTieIds?: boolean;
}

const CASE_VARIANTS = ["a", "B", "b", "A", "é", "E", "e", "É"] as const;

export interface FixtureEvent {
  id: string;
  eventTime: string;
  actor: string;
  action: string;
  outcome: string;
  summary: string;
  taskId: string;
  taskTitle: string;
  projectId?: string;
  runId?: string;
}

export function eventsForSegments(segments: number): number {
  return segments * SEGMENT_SIZE;
}

/** Small deterministic PRNG (mulberry32). Not for security. */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NON_ASCII_FRAGMENTS = ["é", "É", "ß", "Ω", "ω", "日本", "ñ", "İ", "ä", "Ä"];
const ACTIONS = ["task_created", "plan_approved", "run_started", "run_completed", "review_requested"];
const ACTORS = ["operator", "daemon", "agent-ada", "agent-björk"];
const WORDS = ["plan", "merge", "review", "deploy", "résumé", "naïve", "查询", "gate", "retry", "cache"];

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

/** Same rule as history-index.ts: newest first, id as tie-breaker. */
export function compareFixtureEvents(a: FixtureEvent, b: FixtureEvent): number {
  return b.eventTime.localeCompare(a.eventTime) || b.id.localeCompare(a.id);
}

export function generateHistoryEvents(spec: HistoryFixtureSpec): FixtureEvent[] {
  if (!Number.isInteger(spec.events) || spec.events < 0) throw new Error("events must be a non-negative integer.");
  if (!Number.isInteger(spec.tieGroupSize) || spec.tieGroupSize < 1) throw new Error("tieGroupSize must be an integer >= 1.");
  if (!(spec.nonAsciiShare >= 0 && spec.nonAsciiShare <= 1)) throw new Error("nonAsciiShare must be within 0..1.");
  const rng = createRng(spec.seed);
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const events: FixtureEvent[] = [];
  for (let i = 0; i < spec.events; i++) {
    const slot = Math.floor(i / spec.tieGroupSize);
    const wide = rng() < spec.nonAsciiShare;
    const id = spec.caseVariantTieIds
      ? `tie-${String(slot).padStart(6, "0")}-${CASE_VARIANTS[i % spec.tieGroupSize % CASE_VARIANTS.length]}${Math.floor((i % spec.tieGroupSize) / CASE_VARIANTS.length) || ""}`
      : `evt-${String(i).padStart(7, "0")}-${wide ? pick(rng, NON_ASCII_FRAGMENTS) : "x"}-${Math.floor(rng() * 1e6).toString(36)}`;
    const taskNumber = Math.floor(rng() * 40);
    events.push({
      id,
      eventTime: new Date(base + slot * 60_000).toISOString(),
      actor: pick(rng, ACTORS),
      action: pick(rng, ACTIONS),
      outcome: rng() < 0.9 ? "ok" : "failed",
      summary: `${pick(rng, WORDS)} ${pick(rng, WORDS)} ${pick(rng, WORDS)} ${i}`,
      taskId: `task-${taskNumber}`,
      taskTitle: `Task ${taskNumber} ${pick(rng, WORDS)}`,
      ...(rng() < 0.7 ? { projectId: `project-${taskNumber % 5}` } : {}),
      ...(rng() < 0.5 ? { runId: `run-${Math.floor(rng() * 200)}` } : {})
    });
  }
  return events.sort(compareFixtureEvents);
}

/** Create a disposable harness root that this bench owns. */
export async function createBenchRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), BENCH_ROOT_PREFIX));
  await writeFile(path.join(root, BENCH_MARKER), `${MARKER_MAGIC}\n`, "utf8");
  await ensureHarnessRepository(root);
  return root;
}

/**
 * Refuse any root this bench did not create: it must sit directly in the OS
 * temp dir, use our prefix, carry our marker, and differ from the operator's
 * HARNESS_ROOT and default root.
 * shortcut: the marker proves a bench created the root, not which process; fine for a local tool.
 */
export async function assertBenchRoot(root: string): Promise<string> {
  const resolved = await realpath(path.resolve(root)).catch(() => {
    throw new Error(`Refusing bench root that does not exist: ${root}`);
  });
  const tmp = await realpath(os.tmpdir());
  const operatorRoots = [process.env["HARNESS_ROOT"], DEFAULT_HARNESS_ROOT]
    .filter((value): value is string => Boolean(value))
    .map((value) => path.resolve(value));
  if (operatorRoots.includes(resolved)) throw new Error(`Refusing operator root: ${resolved}`);
  if (path.dirname(resolved) !== tmp || !path.basename(resolved).startsWith(BENCH_ROOT_PREFIX)) {
    throw new Error(`Refusing bench root outside ${tmp}/${BENCH_ROOT_PREFIX}*: ${resolved}`);
  }
  const marker = await readFile(path.join(resolved, BENCH_MARKER), "utf8").catch(() => "");
  if (marker.trim() !== MARKER_MAGIC) throw new Error(`Refusing bench root without the bench marker: ${resolved}`);
  return resolved;
}

export async function writeHistoryFixture(root: string, spec: HistoryFixtureSpec): Promise<number> {
  const safe = await assertBenchRoot(root);
  const events = generateHistoryEvents(spec);
  const file = path.join(safe, "data", "state", "history-events.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ version: 1, events }, null, 2)}\n`, "utf8");
  return events.length;
}

/** One run's NDJSON event log in the shape readRunEvents expects. */
export async function writeRunEventsFixture(root: string, runId: string, count: number, seed: number): Promise<void> {
  const safe = await assertBenchRoot(root);
  const rng = createRng(seed);
  const types = ["text_delta", "tool_call", "tool_result", "agent_status"] as const;
  const lines: string[] = [];
  for (let seq = 1; seq <= count; seq++) {
    lines.push(JSON.stringify({
      seq,
      at: new Date(Date.parse("2026-01-01T00:00:00.000Z") + seq * 1000).toISOString(),
      type: pick(rng, types),
      text: `${pick(rng, WORDS)} ${pick(rng, WORDS)} ${"x".repeat(Math.floor(rng() * 120))}`
    }));
  }
  const dir = path.join(safe, "data", "runs", runId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "events.ndjson"), `${lines.join("\n")}\n`, "utf8");
}
