import path from "node:path";
import { packageRoot } from "../inventory/paths.ts";

export function bundledWorkflowsDir(): string {
  return path.join(packageRoot(), "workflows");
}

export function workflowsDir(root: string): string {
  return path.join(root, "workflows");
}
