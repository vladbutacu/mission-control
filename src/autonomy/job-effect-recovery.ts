import { join } from "node:path";
import { readJsonFileLocked, writeJsonFile } from "../core/infra/fs.ts";
import type { Lease } from "../core/storage/claims.ts";
import { runsPathFor } from "../core/tasks/runs.ts";
import type { HarnessRun } from "../core/types.ts";
import type { AutonomyAgentState } from "./agent-run.ts";
import { attemptId } from "./job-identity.ts";

export async function reconcileAgentRun(root: string, lease: Lease, reason?: string) {
  const id = attemptId(lease);
  const projectId = /^project:([a-zA-Z0-9_-]+):/.exec(lease.key.lineage)?.[1];
  const file = runsPathFor(root, projectId);
  await readJsonFileLocked(root, file, [] as HarnessRun[], async runs => {
    const run = runs.find(row => row.projectId === projectId && row.autonomyAttempt?.id === id);
    if (!run?.autonomyAttempt) return;
    const name = run.autonomyAttempt.stateFileName;
    const prefix = projectId ? projectId + "/" : "";
    if (!name.startsWith(prefix) || !/^[a-zA-Z0-9_-]+\.json$/.test(name.slice(prefix.length))) {
      throw Error("Invalid autonomy state file");
    }
    const stateFile = join(root, "data/state", name);
    await readJsonFileLocked(root, stateFile, {} as AutonomyAgentState, async state => {
      if (state.runningAttempt !== id) return;
      const { runningSince: _since, runningAttempt: _attempt, ...rest } = state;
      await writeJsonFile(root, stateFile, rest);
    });
    if (run.status !== "running") return;
    run.status = "interrupted";
    if (reason) run.blockedReason = reason;
    run.completedAt = new Date().toISOString();
    await writeJsonFile(root, file, runs);
  });
}
