import { useEffect, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { fetchDetected, type DetectedMap, type DetectedTool } from "./detected.js";

/**
 * One shared view of detection for every Settings picker and the Tools & models list.
 * Detected data is a view, never saved config: it lives only in memory here.
 */
let map: DetectedMap = {};
let unavailable: string | null = null;
let loaded = false;
const scanning = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function merge(tools: DetectedTool[], replaceAll: boolean): void {
  map = replaceAll ? {} : { ...map };
  for (const tool of tools) map[tool.toolId] = tool;
}

/**
 * Claude Code reads the open project's .claude settings too. Settings is not project-scoped.
 * shortcut: only a lone onboarded project is used; with several, detection shows user settings only.
 */
function projectScope(): { projectId?: string } {
  const projects = ui.data?.projects ?? [];
  return projects.length === 1 && projects[0] ? { projectId: projects[0].id } : {};
}

/** Scan one tool, or all tools. `refresh` skips the server cache (the Re-scan buttons). */
export async function scanDetected(toolId?: string, refresh = false, toolIds: string[] = []): Promise<void> {
  const ids = toolId ? [toolId] : toolIds;
  for (const id of ids) scanning.add(id);
  if (!ids.length) scanning.add("*");
  emit();
  try {
    const tools = await fetchDetected({ ...(toolId ? { toolId } : {}), refresh, ...projectScope() });
    merge(tools, false);
    unavailable = null;
  } catch (error) {
    unavailable = error instanceof Error ? error.message : "Detection is not available.";
  } finally {
    for (const id of ids) scanning.delete(id);
    scanning.delete("*");
    loaded = true;
    emit();
  }
}

export function useDetected(toolIds: string[]): {
  detected: DetectedMap;
  unavailable: string | null;
  isScanning: (toolId: string) => boolean;
  scan: (toolId?: string) => Promise<void>;
} {
  const [, setTick] = useState(0);
  const key = toolIds.join(",");
  useEffect(() => {
    const listener = (): void => setTick((n) => n + 1);
    listeners.add(listener);
    if (!loaded && !scanning.size) void scanDetected(undefined, false, toolIds);
    return () => {
      listeners.delete(listener);
    };
  }, [key]);
  return {
    detected: map,
    unavailable,
    isScanning: (toolId) => scanning.has(toolId) || scanning.has("*"),
    scan: (toolId) => scanDetected(toolId, true, toolIds)
  };
}

/** Pool ids hidden because a tool's override supersedes them. Empty until a scan has answered. */
export function supersededPoolIds(): Set<string> {
  return new Set(Object.values(map).flatMap((tool) => tool.supersededPoolIds ?? []));
}
