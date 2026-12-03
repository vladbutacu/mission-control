import type { VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import type { UsageSnapshots } from "../../../../core/agents/config/usage.ts";
import { Chip } from "../chrome.js";
import { scanClock, toolChip, toolRowLines } from "./detected.js";
import { ToolDetail, ToolLogo } from "./tool-detail.js";
import type { ToolRuntimePresence } from "./tool-setup.js";
import { indexSnapshots, toolUsageSnapshot } from "./tool-usage.js";
import { useDetected } from "./use-detected.js";

type Presence = Record<string, ToolRuntimePresence>;

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

/** Agents → Tools & models: a list of tools (what each really uses) and the selected tool's detail. */
export function ToolsAndModels(): VNode | null {
  const config = ui.data?.agentConfig;
  const toolIds = (config?.tools ?? []).map((tool) => tool.id);
  const { detected, unavailable, isScanning, scan } = useDetected(toolIds);
  const [selectedId, setSelectedId] = useState<string>("");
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
          <h2 class="settings-block-title">Tools <span class="settings-count">{config.tools.length}</span></h2>
          <button type="button" class="btn btn-sm" disabled={anyScanning || probing} onClick={() => void rescan()}>
            {anyScanning ? "Scanning…" : "Re-scan all"}
          </button>
        </div>
        <p class="settings-block-help">
          {unavailable
            ? "Detection is not available right now. Showing saved models."
            : `Detected from each tool's own settings.${scannedAt ? ` Scanned ${scanClock(scannedAt)}.` : ""}`}
        </p>
        <ul class="settings-tool-list">
          {config.tools.map((tool) => {
            const det = detected[tool.id];
            const scanning = isScanning(tool.id);
            const savedCount = config.pools.filter((pool) => pool.toolId === tool.id).length;
            const lines = toolRowLines(det, savedCount, scanning);
            const chip = toolChip(det, scanning);
            const active = selected?.id === tool.id;
            return (
              <li key={tool.id}>
                <button
                  type="button"
                  class={`settings-tool-item${active ? " is-selected" : ""}`}
                  aria-current={active ? "page" : undefined}
                  ref={(el) => { itemRefs.current[tool.id] = el; }}
                  onClick={() => select(tool.id)}
                >
                  <ToolLogo tool={tool} />
                  <span class="settings-tool-item-copy">
                    <span class="settings-tool-item-name">
                      {tool.displayName}
                      {chip ? <Chip tone={chip.tone}>{chip.text}</Chip> : null}
                    </span>
                    <span class="settings-tool-item-line">{lines.provider}</span>
                    {lines.source ? <span class="settings-tool-item-line settings-muted">{lines.source}</span> : null}
                    {lines.models ? <span class="settings-tool-item-line settings-mono">{lines.models}</span> : null}
                  </span>
                </button>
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
