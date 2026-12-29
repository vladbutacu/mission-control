import { createHash } from "node:crypto";
import path from "node:path";

export function projectPolicyPath(root: string, projectId: string, file: "isolation.json" | "trusted-verification.json") {
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("Invalid project ID.");
  const key = createHash("sha256").update(projectId).digest("hex");
  return path.join(root, "data", "state", "projects", key, file);
}
