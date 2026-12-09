import path from "node:path";

import { listFileNames } from "../infra/fs.ts";
import type { IntakeScope } from "../types.ts";
import { intakeTimestamp, readIntakeSessionFile, updateIntakeSessionFile } from "./session.ts";

export async function recoverInterruptedIntake(root: string): Promise<void> {
  const names = await listFileNames(root, path.join(root, "data", "state", "intake-sessions"));
  const scopes: IntakeScope[] = [{ kind: "global" }];
  for (const name of names) {
    const match = /^project-([a-zA-Z0-9_-]+)\.json$/.exec(name);
    if (match?.[1]) scopes.push({ kind: "project", projectId: match[1] });
  }
  for (const scope of scopes) {
    const session = await readIntakeSessionFile(root, scope);
    if (!session || session.status !== "active" || !session.queue?.some((item) => item.status === "running" || item.status === "pending")) continue;
    await updateIntakeSessionFile(root, scope, async (current) => current, (current) => {
      if (!current.queue?.some((item) => item.status === "running" || item.status === "pending")) return current;
      const now = intakeTimestamp();
      return {
        ...current,
        updatedAt: now,
        queue: current.queue.map((item) => item.status === "running" || item.status === "pending"
          ? { ...item, status: "failed" as const, completedAt: now, activity: "classification interrupted", error: "Request was interrupted by a server restart. Retry to classify it again." }
          : item)
      };
    });
  }
}
