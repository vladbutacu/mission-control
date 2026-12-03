import { api } from "@ui/data/api.js";
import type { AgentToolConfig, ModelPoolConfig } from "../../../../core/agents/config/types.ts";

/**
 * Response of `GET /api/agent-config/detected` (shape from the approved Tools & models findings, 4.5).
 * Mirrored here so the UI can be built and tested before the detection backend lands;
 * switch to the shared type once that branch is merged.
 */
export type DetectedStatus = "ok" | "not-installed" | "broken-install" | "needs-login" | "read-error" | "no-detector";

export interface DetectedModel {
  id: string;
  displayName?: string;
  provider: string;
  role?: "opus" | "sonnet" | "haiku" | "default" | "small";
  effortLevels?: string[];
  verification: "verified" | "unverified" | "unknown";
  verifiedBy: "tool-list" | "config" | "template";
  inPoolId?: string;
}

export interface DetectedSource {
  kind: "settings-file" | "process-env" | "tool-config" | "cli-list";
  path?: string;
  keys?: string[];
}

export interface DetectedTool {
  toolId: string;
  status: DetectedStatus;
  command?: { path: string; version?: string };
  provider: { id: string; label: string; host?: string; isOverride: boolean };
  sources: DetectedSource[];
  models: DetectedModel[];
  /** Saved pools the tool's override makes obsolete. Hidden everywhere; never deleted from saved config. */
  supersededPoolIds?: string[];
  scannedAt: string;
  error?: string;
}

export type DetectedMap = Record<string, DetectedTool>;

/** Fetch detection for all tools, or one tool. `refresh` skips the server cache (Re-scan). */
export async function fetchDetected(opts: { toolId?: string; refresh?: boolean } = {}): Promise<DetectedTool[]> {
  const query = new URLSearchParams();
  if (opts.toolId) query.set("tool", opts.toolId);
  if (opts.refresh) query.set("refresh", "1");
  const suffix = query.size ? `?${query}` : "";
  const result = await api<DetectedTool[] | { tools: DetectedTool[] }>(`/api/agent-config/detected${suffix}`);
  if (!result) return [];
  return Array.isArray(result) ? result : result.tools ?? [];
}

export type ToolChip = { text: string; tone: "ok" | "info" | "warn" | "bad" };

/** The chip beside a tool name. Words, never colour alone. */
export function toolChip(detected: DetectedTool | undefined, scanning: boolean): ToolChip | null {
  if (scanning) return { text: "Scanning", tone: "info" };
  if (!detected) return null;
  switch (detected.status) {
    case "not-installed": return { text: "Not installed", tone: "bad" };
    case "broken-install": return { text: "Broken install", tone: "bad" };
    case "read-error": return { text: "Can't read", tone: "warn" };
    case "needs-login": return { text: "Needs sign-in", tone: "warn" };
    case "no-detector": return { text: "Not detected", tone: "info" };
    default: return detected.provider.isOverride ? { text: "Override", tone: "ok" } : { text: "Detected", tone: "ok" };
  }
}

/** Clock time of a scan ("14:02"), or "" when it cannot be read. */
export function scanClock(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function modelPoolId(pool: ModelPoolConfig): string | undefined {
  const index = pool.modelArgs.indexOf("--model");
  return index >= 0 ? pool.modelArgs[index + 1] : undefined;
}

/** The stored pool for a detected model: the server's link first, else a match on the model id. */
export function poolForModel(model: DetectedModel, pools: ModelPoolConfig[]): ModelPoolConfig | undefined {
  if (model.inPoolId) {
    const linked = pools.find((pool) => pool.id === model.inPoolId);
    if (linked) return linked;
  }
  return pools.find((pool) => modelPoolId(pool) === model.id);
}

/** Pools to show and offer in pickers: everything except what the tool's override supersedes. */
export function visiblePools(detected: DetectedTool | undefined, pools: ModelPoolConfig[]): ModelPoolConfig[] {
  const hidden = new Set(detected?.supersededPoolIds ?? []);
  return hidden.size ? pools.filter((pool) => !hidden.has(pool.id)) : pools;
}

/** Visible saved pools that no detected model points at. */
export function pooledWithoutDetection(detected: DetectedTool | undefined, pools: ModelPoolConfig[]): ModelPoolConfig[] {
  const visible = visiblePools(detected, pools);
  if (!detected?.models.length) return visible;
  return visible.filter((pool) => !detected.models.some((model) => poolForModel(model, [pool])));
}

/** Detected models grouped by provider; groups keep first-seen order. */
export function groupByProvider(models: DetectedModel[]): Array<{ provider: string; models: DetectedModel[] }> {
  const groups = new Map<string, DetectedModel[]>();
  for (const model of models) groups.set(model.provider, [...(groups.get(model.provider) ?? []), model]);
  return [...groups].map(([provider, list]) => ({ provider, models: list }));
}

function sourceLine(detected: DetectedTool): string {
  const source = detected.sources[0];
  if (!source) return "";
  switch (source.kind) {
    case "settings-file": return `From ${source.path ?? "its settings file"}${source.keys?.length ? " (env)" : ""}`;
    case "tool-config": return `From ${source.path ?? "its config file"}`;
    case "process-env": return "From your shell environment";
    case "cli-list": return `From ${source.path ?? "its model list command"}`;
  }
}

function modelsLine(detected: DetectedTool): string {
  const { models } = detected;
  if (!models.length) return "No models listed";
  const roles = models.filter((model) => model.role === "opus" || model.role === "sonnet" || model.role === "haiku");
  if (roles.length) {
    const byId = new Map<string, string[]>();
    for (const model of roles) byId.set(model.id, [...(byId.get(model.id) ?? []), model.role as string]);
    return [...byId].map(([id, names]) => `${names.join(", ")} → ${id}`).join(" · ");
  }
  const groups = groupByProvider(models);
  if (groups.length > 1) return `${models.length} models · ${groups.map((g) => `${g.provider} ${g.models.length}`).join(" · ")}`;
  return models.map((model) => model.displayName ?? model.id).slice(0, 4).join(" · ");
}

/** The three lines under a tool name in the list: provider, where it came from, models. */
export function toolRowLines(
  detected: DetectedTool | undefined,
  savedCount: number,
  scanning: boolean
): { provider: string; source: string; models: string } {
  const saved = `${savedCount} saved model${savedCount === 1 ? "" : "s"}, as saved`;
  if (!detected) {
    return {
      provider: scanning ? "Reading its settings…" : "Not scanned yet",
      source: scanning ? "Showing saved models until the scan ends" : "",
      models: scanning ? "" : saved
    };
  }
  switch (detected.status) {
    case "not-installed":
      return { provider: "Can't detect", source: "Not found on your PATH", models: saved };
    case "broken-install":
      return { provider: "Can't detect", source: detected.error ?? "The command's target is missing", models: saved };
    case "read-error":
      return { provider: "Can't detect", source: detected.error ?? "Couldn't read its settings", models: saved };
    case "needs-login":
      return { provider: "Sign in to list models", source: detected.error ?? "", models: saved };
    case "no-detector":
      return { provider: "Can't detect", source: detected.error ?? "No model list available", models: saved };
    default:
      return { provider: detected.provider.label, source: sourceLine(detected), models: modelsLine(detected) };
  }
}

/** One plain sentence for the detail header. */
export function providerSentence(tool: AgentToolConfig, detected: DetectedTool | undefined): string {
  if (!detected || detected.status !== "ok") return "";
  if (detected.provider.isOverride) {
    return `Uses ${detected.provider.label} models instead of ${tool.displayName}'s own, as set in your settings.`;
  }
  return `Uses ${detected.provider.label}.`;
}

/** A failed re-scan that still carries older data to show. */
export function isStale(detected: DetectedTool | undefined): boolean {
  return Boolean(detected && detected.status === "ok" && detected.error);
}
