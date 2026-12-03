import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { AgentConfigBundle, AgentToolConfig } from "../../../../core/agents/config/types.ts";
import type { ToolExtension } from "../../../../core/agents/extensions/types.ts";
import type { UsageSnapshot } from "../../../../core/agents/config/usage.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { confirm } from "@ui/overlays/confirm.js";
import { AgentLogo, isKnownAgentLogo } from "@ui/features/tasks/detail/workflow/panel/agent-logo.js";
import { agentVisual } from "@ui/features/tasks/detail/workflow/panel/step-setting-visual.js";
import { EditRow, EditRowList, FactRow } from "@ui/shared/components/edit-row.js";
import { Chip } from "../chrome.js";
import { AgentCliSetupModal } from "./cli-setup-modal.js";
import { ExtensionsModal } from "./extensions-modal.js";
import {
  isStale, pooledWithoutDetection, providerSentence, scanClock, toolChip, visiblePools,
  type DetectedTool
} from "./detected.js";
import { AddModelDialog, DetectedModels, PooledModelRow } from "./tool-models.js";
import { toolSetupActions, type ToolRuntimePresence, type ToolSetupMode } from "./tool-setup.js";
import { toolUsageText } from "./tool-usage.js";

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

export function ToolLogo({ tool }: { tool: AgentToolConfig }): VNode {
  const visual = agentVisual(tool.id, tool.displayName);
  return (
    <span class="settings-tool-logo" style={isKnownAgentLogo(tool.id) ? undefined : `color:${visual.color}`}>
      {isKnownAgentLogo(tool.id) ? <AgentLogo id={tool.id} title={tool.displayName} /> : visual.initial}
    </span>
  );
}

/** Failure and stale banners, in words. The stored models stay visible under them. */
function ToolNotices({ tool, detected, presence, onSetup }: {
  tool: AgentToolConfig;
  detected: DetectedTool | undefined;
  presence: ToolRuntimePresence | undefined;
  onSetup: (mode: ToolSetupMode) => void;
}): VNode | null {
  if (!detected) return null;
  const setup = toolSetupActions(tool, presence);
  if (detected.status === "broken-install" || detected.status === "not-installed") {
    return (
      <div class="settings-notice is-bad" role="status">
        <p>{detected.status === "broken-install" ? "Install looks broken." : `${tool.displayName} is not installed.`}{" "}
          {detected.error ?? ""} Saved models are shown as saved.</p>
        {tool.setup?.installShell ? (
          <button type="button" class="btn btn-primary btn-sm" onClick={() => onSetup("install")}>Open install steps</button>
        ) : null}
        <p class="settings-notice-hint">The steps open in a terminal. Press Re-scan when they finish.</p>
      </div>
    );
  }
  if (detected.status === "needs-login") {
    return (
      <div class="settings-notice is-warn" role="status">
        <p>Sign in to list {tool.displayName}'s models. Saved models are shown meanwhile.</p>
        {setup.showLogin || tool.setup?.loginShell ? (
          <button type="button" class="btn btn-primary btn-sm" onClick={() => onSetup("login")}>Sign in…</button>
        ) : null}
      </div>
    );
  }
  if (detected.status === "read-error") {
    return (
      <div class="settings-notice is-warn" role="status">
        <p>{detected.error ?? "Couldn't read the tool's settings."} Showing saved models instead.</p>
      </div>
    );
  }
  if (detected.status === "no-detector") {
    return (
      <div class="settings-notice" role="status">
        <p>{detected.error ?? `Can't detect models for ${tool.displayName} here.`} Showing saved models.</p>
      </div>
    );
  }
  if (isStale(detected)) {
    return (
      <div class="settings-notice is-warn" role="status">
        <p>Showing the last scan, as of {scanClock(detected.scannedAt) || "an earlier time"}. {detected.error}</p>
      </div>
    );
  }
  return null;
}

function SourceRows({ detected }: { detected: DetectedTool }): VNode {
  return (
    <>
      <FactRow
        label="Provider"
        value={<>
          {detected.provider.isOverride ? <Chip tone="ok">Override</Chip> : null}{" "}
          {detected.provider.label}{detected.provider.host ? ` · ${detected.provider.host}` : ""}
        </>}
      />
      {detected.sources.map((source, index) => (
        <FactRow
          key={`${source.kind}-${index}`}
          label={source.kind === "cli-list" ? "Model list command" : source.kind === "process-env" ? "Shell environment" : "Settings read"}
          value={[source.path, source.keys?.length ? `${source.keys.join(", ")} (names only)` : ""].filter(Boolean).join(" · ")}
          mono
        />
      ))}
    </>
  );
}

export function ToolDetail({ tool, config, detected, scanning, presence, extensions, usage, onRescan, onSetupDone, onBack, onRefreshUsage, onRefreshExtensions }: {
  tool: AgentToolConfig;
  config: AgentConfigBundle;
  detected: DetectedTool | undefined;
  scanning: boolean;
  presence: ToolRuntimePresence | undefined;
  extensions: ToolExtension[];
  usage: UsageSnapshot | undefined;
  onRescan: () => void;
  onSetupDone: (toolId: string) => void;
  onBack: () => void;
  onRefreshUsage: () => void;
  onRefreshExtensions: () => void;
}): VNode {
  const [busy, setBusy] = useState(false);
  const [setupMode, setSetupMode] = useState<ToolSetupMode | null>(null);
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const allPools = config.pools.filter((pool) => pool.toolId === tool.id);
  const pools = visiblePools(detected, allPools);
  const unmatched = pooledWithoutDetection(detected, allPools);
  const hasModels = Boolean(detected?.models.length);
  const chip = toolChip(detected, scanning);
  const supportsExtensions = tool.adapter === "claude" || tool.adapter === "codex" || tool.id === "kiro" || tool.id === "cursor";
  const sentence = providerSentence(tool, detected);
  const scanned = scanClock(detected?.scannedAt);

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

  async function remove(): Promise<void> {
    const ok = await confirm({
      title: `Delete ${tool.displayName}?`,
      message: `Remove tool "${tool.id}" and its model pools.`,
      confirmLabel: "Delete",
      tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/agent-config/tools/${tool.id}`, { method: "DELETE" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to delete tool.", { tone: "error" });
    }
  }

  return (
    <div class="settings-tool-detail">
      <button type="button" class="btn btn-sm btn-ghost settings-back-btn" onClick={onBack}>
        <span aria-hidden="true">↑</span> Back to tools
      </button>
      <header class="settings-tool-head">
        <ToolLogo tool={tool} />
        <div class="settings-tool-title">
          <h2>{tool.displayName} {chip ? <Chip tone={chip.tone}>{chip.text}</Chip> : null}</h2>
          {detected?.status === "ok" ? <div class="settings-tool-provider">{detected.provider.label}</div> : null}
          {sentence ? <p>{sentence}</p> : null}
          {scanned ? <p class="settings-muted">Scanned {scanned}</p> : null}
        </div>
        <div class="settings-tool-actions">
          <label class="settings-switch-label">
            <span>Enabled</span>
            <span class="settings-switch">
              <input type="checkbox" checked={tool.enabled} disabled={busy} onChange={() => void toggle()} />
              <span class="settings-switch-track" />
            </span>
          </label>
          <button type="button" class="btn" disabled={scanning} onClick={onRescan}>
            {scanning ? "Scanning…" : `Re-scan ${tool.displayName}`}
          </button>
        </div>
      </header>

      <ToolNotices tool={tool} detected={detected} presence={presence} onSetup={setSetupMode} />

      <div class="v4-td-body">
        <div class="v4-td-main">
      <EditRowList
        title="Models it can use"
        description="“In pool” means the model can be picked in workflow steps. Add a detected model to the pool to use it."
        actions={<button type="button" class="btn btn-sm" onClick={() => setAdding(true)}>Add model</button>}
      >
        {hasModels && detected ? <DetectedModels tool={tool} detected={detected} pools={pools} /> : null}
        {unmatched.length && hasModels ? (
          <h3 class="settings-subhead">
            {detected?.provider.isOverride ? "Saved in your pool" : "Saved in your pool · from the built-in list"}
          </h3>
        ) : null}
        {unmatched.map((pool) => (
          <PooledModelRow key={pool.id} pool={pool} note={hasModels ? undefined : "as saved"} />
        ))}
        {!hasModels && !unmatched.length ? <p class="settings-muted">No models yet. Use Add model.</p> : null}
      </EditRowList>

        </div>
        <div class="v4-td-side">
      {detected ? <EditRowList title="Where this comes from"><SourceRows detected={detected} /></EditRowList> : null}

      {supportsExtensions ? (
        <EditRowList title="Extensions">
          <EditRow label="Extensions" hint="Install and switch tool extensions."
            value={`${extensions.length} installed`} onOpen={() => setExtensionsOpen(true)} />
        </EditRowList>
      ) : null}

      <details class="settings-advanced">
        <summary>Advanced · command, usage{tool.builtin ? "" : ", delete"}</summary>
        <div class="edit-row-list">
          <FactRow label="Command" value={presence?.command ?? tool.command} mono />
          <FactRow label="Usage" value={toolUsageText(tool, usage)} />
          {detected ? <FactRow label="Last scan (cached 5 min; Re-scan skips the cache)" value={scanned || "unknown"} /> : null}
        </div>
        <div class="settings-inline-actions">
          <button type="button" class="btn btn-sm" onClick={onRefreshUsage}>Refresh usage</button>
          <button type="button" class="btn btn-sm" onClick={onRefreshExtensions}>Refresh extensions</button>
        </div>
        {!tool.builtin ? (
          <button type="button" class="settings-danger-link" onClick={() => void remove()}>Delete {tool.displayName}…</button>
        ) : null}
      </details>

        </div>
      </div>

      {adding ? <AddModelDialog toolId={tool.id} onClose={() => setAdding(false)} /> : null}
      {supportsExtensions ? (
        <ExtensionsModal tool={tool} extensions={extensions} open={extensionsOpen} onClose={() => setExtensionsOpen(false)} />
      ) : null}
      {setupMode ? (
        <AgentCliSetupModal tool={tool} mode={setupMode} open onClose={() => setSetupMode(null)}
          onProbed={(id) => onSetupDone(id)} />
      ) : null}
    </div>
  );
}
