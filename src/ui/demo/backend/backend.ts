import type { AppState } from "@ui/app/types.js";
import { DEMO_AGENT_CONFIG, DEMO_AGENTS, DEMO_EXTENSIONS, demoUsage } from "../fixtures/agents.js";
import { demoJobs, demoMemory, demoProjects } from "../fixtures/projects.js";
import { demoTickets } from "../fixtures/tickets.js";
import { DEMO_DEFAULT_WORKFLOW, DEMO_WORKFLOWS } from "../fixtures/workflows.js";
import { type DemoRequest, type DemoResponse, fail, ok } from "./routes-shared.js";
import { handleSystem } from "./routes-system.js";
import { handleTask } from "./routes-tasks.js";

export interface DemoBackend {
  /** Answer one API request from memory. */
  handle(req: DemoRequest): DemoResponse;
  /** Current state, as `/api/state` returns it. */
  snapshot(): AppState;
  /** Call `listener` after every change, with the scopes that changed. */
  subscribe(listener: (scopes: string[]) => void): () => void;
  /** Throw away every edit and start again from the fixtures. */
  reset(): void;
  /** Start time of a run, for the event replay. */
  runStart(runId: string): number | undefined;
  now(): number;
}

/** What the routes may touch. Kept apart from the public surface above. */
export interface DemoContext {
  state: AppState;
  now(): number;
  emit(scopes?: string[]): void;
  /** Run `fn` after `ms`; used to let a made-up agent "work" for a moment. */
  later(ms: number, fn: () => void): void;
  nextId(prefix: string): string;
}

export function initialState(now: number): AppState {
  const tickets = demoTickets(now);
  return {
    root: "demo",
    settings: { defaultAgent: "claude", activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 }, theme: "dark", projectsRoot: "/work" },
    agents: DEMO_AGENTS,
    agentConfig: DEMO_AGENT_CONFIG,
    agentExtensions: DEMO_EXTENSIONS,
    agentUsageSnapshots: demoUsage(now),
    backupSchedule: {
      enabled: false, destination: "", intervalHours: 24, retentionCount: 7, installationId: "", restorePaused: false,
      lastAttemptAt: null, lastSuccessfulBackup: null, latestFailure: null, latestRotationFailure: null
    },
    connectors: {
      providers: [{ id: "github", displayName: "GitHub", tokenHint: "Paste a GitHub personal access token.", tokenHelpUrl: "https://github.com/settings/tokens", ghCliAvailable: false }],
      connections: [{ id: "conn-github", providerId: "github", status: "connected", authMethod: "token", accountLabel: "example-org", scopes: ["repo"], connectedAt: new Date(now - 30 * 86_400_000).toISOString(), config: { github: { owner: "example-org" } } }]
    },
    tasks: tickets.tasks,
    runs: tickets.runs,
    memoryPages: demoMemory(now),
    autonomyJobs: demoJobs(now),
    projects: demoProjects(now),
    workflows: DEMO_WORKFLOWS,
    workflow: DEMO_DEFAULT_WORKFLOW,
    stageAgentOverrides: {},
    stageModelPoolOverrides: {},
    inflightTaskIds: tickets.inflightTaskIds,
    interactiveSessions: [],
    activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 },
    editors: []
  };
}

export function createDemoBackend(clock: () => number = Date.now): DemoBackend {
  let startedAt = clock();
  let state = initialState(startedAt);
  let counter = 0;
  const listeners = new Set<(scopes: string[]) => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const ctx: DemoContext = {
    get state() {
      return state;
    },
    now: clock,
    emit(scopes = ["all"]) {
      for (const listener of listeners) listener(scopes);
    },
    later(ms, fn) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
    },
    nextId(prefix) {
      counter += 1;
      return `${prefix}-demo-${counter}`;
    }
  };

  return {
    handle(req) {
      try {
        if (req.method === "GET" && req.path === "/api/state/shell") {
          return ok({ theme: state.settings?.theme ?? "dark", projects: structuredClone(state.projects ?? []) });
        }
        if (req.method === "GET" && req.path === "/api/state/preferences") {
          return ok({ root: state.root, settings: structuredClone(state.settings) });
        }
        if (req.method === "GET" && req.path === "/api/state/scopes") {
          return ok({ snapshot: "demo", part: 0, data: structuredClone(state), next: null });
        }
        if (req.method === "GET" && req.path === "/api/state") return ok(structuredClone(state));
        return handleTask(ctx, req) ?? handleSystem(ctx, req) ?? fail(req.method === "GET" ? 404 : 400, req.method === "GET" ? "Not found in the demo." : "This action is not available in the demo.");
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : "Something went wrong in the demo.");
      }
    },
    snapshot: () => structuredClone(state),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      startedAt = clock();
      state = initialState(startedAt);
      for (const listener of listeners) listener(["all"]);
    },
    runStart(runId) {
      const run = state.runs.find((r) => r.id === runId);
      return run ? Date.parse(run.startedAt) : undefined;
    },
    now: clock
  };
}
