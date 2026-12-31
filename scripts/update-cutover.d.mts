import type { UpdateAttempt } from "./update-record.mjs";
export function cutover(options: {
  root: string;
  id: string;
  original: string;
  candidate: string;
  target: string;
  env: NodeJS.ProcessEnv;
  update: (patch: Partial<UpdateAttempt>) => unknown;
  log: (code: string) => void;
  timing?: { readyMs?: number; failureMs?: number; successMs?: number; handoffMs?: number; idleMs?: number };
}): Promise<void>;
