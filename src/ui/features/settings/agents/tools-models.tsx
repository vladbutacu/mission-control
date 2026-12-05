import type { VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import type { UsageSnapshots } from "../../../../core/agents/config/usage.ts";
import { EditRowSwitch } from "@ui/shared/components/edit-row.js";
import type { AgentConfigBundle, AgentToolConfig } from "../../../../core/agents/config/types.ts";
import { Chip } from "../chrome.js";
import { poolForModel, scanClock, toolChip, toolRowLines, visiblePools, type DetectedTool } from "./detected.js";
import { ToolDetail, ToolLogo } from "./tool-detail.js";
import type { ToolRuntimePresence } from "./tool-setup.js";
import { indexSnapshots, toolUsageSnapshot } from "./tool-usage.js";
import { useDetected } from "./use-detected.js";

type Presence = Record<string, ToolRuntimePresence>;

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

/** "2 of 8 models in pool": pools a step can pick, out of everything the tool lists or has saved. */
export function poolCount(config: AgentConfigBundle, tool: AgentToolConfig, detected: DetectedTool | undefined): { inPool: number; total: number } {
  const saved = config.pools.filter((pool) => pool.toolId === tool.id);
  const inPool = visiblePools(detected, saved).length;
  const unpooled = (detected?.models ?? []).filter((model) => !poolForModel(model, saved)).length;
  return { inPool, total: inPool + unpooled };
}

/** The count line under a tool name. A tool that is off has no models in use, so it says "Off". */
export function poolLine(config: AgentConfigBundle, tool: AgentToolConfig, detected: DetectedTool | undefined): string {
  if (!tool.enabled) return "Off";
  const { inPool, total } = poolCount(config, tool, detected);
  return `${inPool} of ${total} models in pool`;
}

function ToolSwitch({ tool }: { tool: AgentToolConfig }): VNode {
  const [busy, setBusy] = useState(false);
  async function toggle(): Promise<void> {
    setBusy(true);
    try {
      await api("/api/agent-config/tools", { method: "PUT", body: JSON.stringify({ ...tool, enabled: !tool.enabled }) });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to update tool.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return <EditRowSwitch label={`${tool.displayName} enabled`} checked={tool.enabled} disabled={busy} onChange={() => void toggle()} />;
}

/** Agents → Tools & models: a list of tools (what each really uses) and the selected tool's detail. */
export function ToolsAndModels(): VNode | null {
  const config = ui.data?.agentConfig;
  const toolIds = (config?.tools ?? []).map((tool) => tool.id);
  const { detected, unavailable, isScanning, scan } = useDetected(toolIds);
  const [selectedId, setSelectedId] = useState(() => new URLSearchParams(globalThis.location?.hash.split("?")[1]).get("tool") ?? "");
  const [presence, setPresence] = useState<Presence>({});
  const [probing, setProbing] = useState(false);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const detailRef = useRef<HTMLDivElement>(null);
  const selected = config?.tools.find((tool) => tool.id === selectedId) ?? config?.tools[0];

  async function probe(toolId?: string): Promise<void> {
    setProbing(true);
    try {
      const result = await api<{ runtimeDiagnostics?: Presence }>("/api/agent-config/probe", {
        method: "POST",
        body: JSON.stringify(toolId ? { toolId } : {})
      });
      if (result?.runtimeDiagnostics) setPresence((prev) => (toolId ? { ...prev, ...result.runtimeDiagnostics } : { ...result.runtimeDiagnostics }));
    } catch {
      /* presence is best-effort; detection reports the failure in words */
    } finally {
      setProbing(false);
    }
  }

  useEffect(() => {
    void probe();
  }, [toolIds.join(",")]);

  if (!config) return null;
  const usage = ui.data?.agentUsageSnapshots as UsageSnapshots | undefined;
  const snapshots = indexSnapshots(usage);
  const scannedAt = Object.values(detected).map((tool) => tool.scannedAt).sort().pop();
  const anyScanning = toolIds.some((id) => isScanning(id));

  // Stacked (≤1080px) the detail sits below the list: bring it into view and move focus to it.
  function select(toolId: string): void {
    setSelectedId(toolId);
    if (window.matchMedia("(max-width: 1080px)").matches) {
      requestAnimationFrame(() => {
        detailRef.current?.focus();
        detailRef.current?.scrollIntoView({ block: "start" });
      });
    }
  }

  async function rescan(toolId?: string): Promise<void> {
    await Promise.all([scan(toolId), probe(toolId)]);
    toast(toolId ? "Re-scanned." : "Re-scanned all tools.", { tone: "success" });
  }

  async function bulk(path: string, ok: string): Promise<void> {
    try {
      await api(path, { method: "POST" });
      toast(ok, { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Request failed.", { tone: "error" });
    }
  }

  return (
    <div class="settings-split">
      <div class="settings-split-list">
        <div class="settings-list-head">
          <h2 class="settings-block-title">Tools <span class="settings-count">{config.tools.filter((tool) => tool.enabled).length} of {config.tools.length} on</span></h2>
          <span class="v4-scan">
            {scannedAt ? <span class="settings-muted">Scanned {scanClock(scannedAt)}</span> : null}
            <button type="button" class="btn btn-sm" disabled={anyScanning || probing} onClick={() => void rescan()}>
              {anyScanning ? "Scanning…" : "Re-scan all"}
            </button>
          </span>
        </div>
        {unavailable ? <p class="settings-block-help">Detection is not available right now. Showing saved models.</p> : null}
        <ul class="settings-tool-list">
          {config.tools.map((tool) => {
            const det = detected[tool.id];
            const scanning = isScanning(tool.id);
            const savedCount = config.pools.filter((pool) => pool.toolId === tool.id).length;
            const lines = toolRowLines(det, savedCount, scanning);
            const chip = tool.adapter === "native" ? null : toolChip(det, scanning);
            const active = selected?.id === tool.id;
            const broken = tool.enabled && det !== undefined && det.status !== "ok" && det.status !== "needs-login";
            return (
              <li key={tool.id} class={`v4-tool${tool.enabled ? "" : " is-off"}`}>
                <button
                  type="button"
                  class={`settings-tool-item${active ? " is-selected" : ""}`}
                  aria-current={active ? "page" : undefined}
                  aria-label={`Open ${tool.displayName}`}
                  ref={(el) => { itemRefs.current[tool.id] = el; }}
                  onClick={() => select(tool.id)}
                >
                  <ToolLogo tool={tool} />
                  <span class="settings-tool-item-copy">
                    <span class="settings-tool-item-name">{tool.displayName}</span>
                    <span class="settings-tool-item-line">{lines.provider}</span>
                    <span class="settings-tool-item-line">{poolLine(config, tool, det)}</span>
                    {broken ? <span class="settings-tool-item-line v4-bad">Turned on, but it cannot run</span> : null}
                  </span>
                </button>
                <span class="v4-tool-aside">
                  <span class={`v4-tool-state${tool.enabled ? " is-on" : ""}`}>{tool.enabled ? "On" : "Off"}</span>
                  <ToolSwitch tool={tool} />
                  {chip ? (tool.enabled ? <Chip tone={chip.tone}>{chip.text}</Chip> : <Chip>{chip.text}</Chip>) : null}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      {selected ? (
        <div class="settings-split-detail" ref={detailRef} tabIndex={-1} aria-label={`${selected.displayName} details`}>
          <ToolDetail
            key={selected.id}
            tool={selected}
            config={config}
            detected={detected[selected.id]}
            scanning={isScanning(selected.id)}
            presence={presence[selected.id]}
            extensions={(ui.data?.agentExtensions?.extensions ?? []).filter((entry) => entry.toolId === selected.id)}
            usage={toolUsageSnapshot(selected.id, config.pools.filter((pool) => pool.toolId === selected.id), snapshots)}
            onRescan={() => void rescan(selected.id)}
            onSetupDone={(id) => void rescan(id)}
            onBack={() => itemRefs.current[selected.id]?.focus()}
            onRefreshUsage={() => void bulk("/api/agent-config/usage/refresh", "Usage refreshed for provider-backed tools.")}
            onRefreshExtensions={() => void bulk("/api/agent-config/extensions/discover", "Extensions refreshed from tool configs on disk.")}
          />
        </div>
      ) : null}
    </div>
  );
}
