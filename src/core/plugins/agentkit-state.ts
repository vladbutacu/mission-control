import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { withFileLock, writeJsonFile } from "../infra/fs.ts";

export type AgentKitSelection = (
  { mode: "managed"; digest: string } | { mode: "disconnected" } | { mode: "shared" }
) & { pendingRemoval?: string };

export function managedAgentKitRoot(root: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid AgentKit release digest.");
  return path.join(root, "data", "plugins", "agentkit", digest);
}

function selectionFile(root: string): string {
  return path.join(root, "data", "state", "agentkit-plugin.json");
}

export async function agentKitSelection(root: string): Promise<AgentKitSelection> {
  let text: string;
  try {
    text = await readFile(selectionFile(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mode: "shared" };
    throw error;
  }
  const value = JSON.parse(text);
  if (
    value?.pendingRemoval !== undefined &&
    (typeof value.pendingRemoval !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.pendingRemoval) ||
      value.pendingRemoval === value.digest)
  )
    throw new Error("Invalid pending AgentKit removal.");
  const cleanup = value?.pendingRemoval ? { pendingRemoval: value.pendingRemoval as string } : {};
  if (value?.mode === "shared" || value?.mode === "disconnected") return { mode: value.mode, ...cleanup };
  if (value?.mode === "managed" && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest)) {
    return { mode: "managed", digest: value.digest, ...cleanup };
  }
  throw new Error("Invalid AgentKit plugin selection.");
}

export function selectAgentKit(root: string, selection: AgentKitSelection): Promise<void> {
  return writeJsonFile(root, selectionFile(root), selection);
}

export function agentKitSharedRoot(): string {
  return path.resolve(process.env["HARNESS_AGENTKIT_ROOT"] || path.join(homedir(), ".agentkit"));
}

export async function agentKitPluginRoot(harnessRoot: string): Promise<string | null> {
  const selection = await agentKitSelection(harnessRoot);
  if (selection.mode === "disconnected") return null;
  if (selection.mode === "managed") return managedAgentKitRoot(harnessRoot, selection.digest);
  return agentKitSharedRoot();
}

export function withAgentKitActivation<T>(root: string, operation: () => Promise<T>) {
  return withFileLock(root, path.join(root, "data", "state", "plugin-activation"), operation);
}
