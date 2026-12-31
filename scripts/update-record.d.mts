export interface UpdateAttempt {
  id: string;
  installation: string;
  from: string;
  to: string;
  mode: "now" | "idle";
  stage: "queued" | "preparing" | "installing" | "validating" | "prepared" | "handoff" | "switching" | "starting" | "finished";
  result: null | "ok" | "failed" | "interrupted";
  handoffPort?: number;
  ownerPid: number;
  buildToken?: string;
  startedAt: string;
  heartbeatAt: string;
  lastProgressAt: string;
  deadlineAt: string;
  diagnostic: string | null;
  candidate: string | null;
  progress: string | null;
}
export function readAttempt(root: string): UpdateAttempt | null;
export function reconcileAttempt(root: string): UpdateAttempt | null;
export function claimAttempt(root: string, from: string, to: string, mode: "now" | "idle", installation: string): UpdateAttempt | null;
export function transition(root: string, id: string, patch: Partial<UpdateAttempt>): UpdateAttempt | null;
export function recordPath(root: string): string;
export const INSTALL_MS: number;
export function buildPath(root: string, id: string, token: string): string;
export function readBuild(root: string, id: string, token: string): { state: string } | null;
export function writeBuild(root: string, id: string, token: string, state: string): void;
