import type { Recurrence } from "../core/time/recurrence.ts";

export interface Watch {
  budget?: string;
  original?: number;
  owner: string;
  id: string;
  revision: number;
  authority: string;
  expiresAt: number;
  target: string;
  project: string;
  generation: number;
  workflowDigest: string;
  trigger: Recurrence | { kind: "change" };
  nextRun: number | null;
}

export interface Observation {
  revision: number;
  waiting: boolean;
}

export interface WatchPort {
  current<T>(work: (watch: Watch) => Promise<T>): Promise<T | undefined>;
  observe(watch: Watch, signal?: AbortSignal): Promise<Observation | undefined>;
}

export interface RunStore {
  path: string;
  key: Buffer;
  create: boolean;
}

export type Wake = ({ kind: "clock" } | { kind: "change"; revision: number }) & { chain?: string[]; fanout?: number };
export type RunOutcome = "committed" | "skipped";

export interface Receipt {
  occurrence: string;
  epoch: number;
  revision: number;
  outcome: "waiting" | "clear";
}

export class WatchDenied extends Error {}

export type Pause = "cycle" | "frequency" | "quota" | "transient" | "denied" | "attempts" | "fanout";

export interface Recovery {
  authorizationDigest: string;
  revision: number;
  authority: string;
  version: number;
  pause: Pause | null;
}
