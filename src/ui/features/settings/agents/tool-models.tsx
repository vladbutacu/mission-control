import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { AgentToolConfig, ModelPoolConfig } from "../../../../core/agents/config/types.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { Chip, EditDialog, RowButton } from "../chrome.js";
import { groupByProvider, modelPoolId, poolForModel, type DetectedModel, type DetectedTool } from "./detected.js";
import { CostEffortDialog } from "./routing-preferences.js";

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

function slug(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || id;
}

/** Save a model as a pool. Add to pool turns the model on. Pool ids allow only [A-Za-z0-9._-]. */
export async function addPool(
  toolId: string,
  displayName: string,
  modelId: string,
  modelEnv: Record<string, string> = {}
): Promise<void> {
  await api("/api/agent-config/pools", {
    method: "PUT",
    body: JSON.stringify({
      id: `${toolId}-${slug(modelId)}`,
      toolId,
      displayName,
      modelArgs: ["--model", modelId],
      modelEnv,
      capabilities: ["author", "reviewer", "code", "plan", "review"],
      features: ["large-context"],
      tier: "paid",
      usage: { kind: "usage-only" },
      usageSource: "none",
      enabled: true,
      builtin: false
    })
  });
}

function verifiedText(model: DetectedModel): string {
  const how = model.verifiedBy === "tool-list" ? "listed by tool" : model.verifiedBy === "config" ? "set in settings" : "from template";
  return `${model.verification} · ${how}`;
}

function PoolSwitch({ pool }: { pool: ModelPoolConfig }): VNode {
  const [busy, setBusy] = useState(false);
  async function toggle(): Promise<void> {
    setBusy(true);
    try {
      await api("/api/agent-config/pools", { method: "PUT", body: JSON.stringify({ ...pool, enabled: !pool.enabled }) });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to update model.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <label class="settings-switch" title={pool.enabled ? "Shown in step model dropdown" : "Hidden from step model dropdown"}>
      <input type="checkbox" aria-label={`${pool.displayName} enabled`} checked={pool.enabled} disabled={busy}
        onChange={() => void toggle()} />
      <span class="settings-switch-track" />
    </label>
  );
}

/** A model that is in the pool: the row opens Cost & effort; the switch acts on the spot. */
export function PooledModelRow({ pool, note, chips }: { pool: ModelPoolConfig; note?: string | undefined; chips?: VNode | null | undefined }): VNode {
  const [open, setOpen] = useState(false);
  const identity = pool.identity ? `${pool.toolId} → ${pool.identity.provider}/${pool.identity.configuredModel}` : null;
  const state = pool.identity?.verificationState;
  return (
    <>
      <RowButton
        label={pool.displayName}
        description={[note ?? modelPoolId(pool), identity].filter(Boolean).join(" · ")}
        value={<>
          {chips}
          {state && state !== "verified" ? <span class={`pool-verification is-${state}`} title={`Identity ${state}`}>{state}</span> : null}
          <Chip tone="ok">In pool</Chip>
        </>}
        onOpen={() => setOpen(true)}
        aside={<PoolSwitch pool={pool} />}
      />
      {open ? <CostEffortDialog pool={pool} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function DetectedModelRow({ tool, model, pools }: { tool: AgentToolConfig; model: DetectedModel; pools: ModelPoolConfig[] }): VNode {
  const pool = poolForModel(model, pools);
  const [busy, setBusy] = useState(false);
  const name = model.displayName ?? model.id;
  const meta = [model.provider, model.role ? `role ${model.role}` : ""].filter(Boolean).join(" · ");
  const verified = <Chip tone={model.verification === "verified" ? "info" : "warn"}>{verifiedText(model)}</Chip>;
  if (pool) return <PooledModelRow pool={pool} note={`${model.id} · ${meta}`} chips={verified} />;
  async function add(): Promise<void> {
    setBusy(true);
    try {
      await addPool(tool.id, name, model.id);
      toast(`Added ${name} to the pool.`, { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to add the model.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="settings-static-row">
      <span class="settings-rowbtn-copy">
        <span class="settings-rowbtn-label">{name}</span>
        <span class="settings-rowbtn-desc">{model.id} · {meta}</span>
      </span>
      <span class="settings-rowbtn-value">{verified}<Chip>Not in pool</Chip></span>
      <button type="button" class="btn btn-sm" disabled={busy} aria-label={`Add ${name} to pool`} onClick={() => void add()}>
        {busy ? "Adding…" : "Add to pool"}
      </button>
    </div>
  );
}

/** Detected models, flat, or grouped by provider (collapsed past the first groups) with a filter box. */
export function DetectedModels({ tool, detected, pools }: { tool: AgentToolConfig; detected: DetectedTool; pools: ModelPoolConfig[] }): VNode {
  const [filter, setFilter] = useState("");
  const groups = groupByProvider(detected.models);
  const needle = filter.trim().toLowerCase();
  const match = (model: DetectedModel): boolean =>
    !needle || `${model.id} ${model.displayName ?? ""} ${model.provider}`.toLowerCase().includes(needle);
  if (groups.length <= 1) {
    return <div class="settings-rows">{detected.models.map((model) => (
      <DetectedModelRow key={`${model.provider}/${model.id}/${model.role ?? ""}`} tool={tool} model={model} pools={pools} />
    ))}</div>;
  }
  return (
    <div class="settings-stack">
      <input class="input" type="search" placeholder={`Filter ${detected.models.length} models…`}
        aria-label="Filter models" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
      {groups.map((group, index) => {
        const shown = group.models.filter(match);
        if (!shown.length) return null;
        return (
          <details key={group.provider} class="settings-group-details" open={index < 2 || Boolean(needle)}>
            <summary>{group.provider} <span class="settings-count">{shown.length}</span></summary>
            <div class="settings-rows">{shown.map((model) => (
              <DetectedModelRow key={model.id} tool={tool} model={model} pools={pools} />
            ))}</div>
          </details>
        );
      })}
    </div>
  );
}

/** Add a model by hand: a create dialog. Custom provider env stays one step deeper. */
export function AddModelDialog({ toolId, onClose }: { toolId: string; onClose: () => void }): VNode {
  const [displayName, setDisplayName] = useState("");
  const [modelId, setModelId] = useState("");
  const [envRaw, setEnvRaw] = useState("");
  const [saving, setSaving] = useState(false);

  async function create(): Promise<void> {
    let env: Record<string, string> = {};
    if (envRaw.trim()) {
      try {
        const parsed: unknown = JSON.parse(envRaw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        env = parsed as Record<string, string>;
      } catch {
        toast('Model env must be a JSON object, e.g. {"ANTHROPIC_BASE_URL":"https://..."}', { tone: "error" });
        return;
      }
    }
    setSaving(true);
    try {
      await addPool(toolId, displayName.trim(), modelId.trim(), env);
      toast(`Added model "${displayName.trim()}".`, { tone: "success" });
      refresh();
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to add model.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <EditDialog
      title="Add model"
      description="Add a model by hand. It is switched on once added."
      saveLabel="Create"
      saving={saving}
      saveDisabled={!displayName.trim() || !modelId.trim()}
      onClose={onClose}
      onSave={create}
    >
      <label class="settings-field">
        <span>Display name</span>
        <input class="input" value={displayName} placeholder="GLM 5.2" onInput={(e) => setDisplayName(e.currentTarget.value)} />
      </label>
      <label class="settings-field">
        <span>Model id</span>
        <input class="input" value={modelId} placeholder="glm-5.2" onInput={(e) => setModelId(e.currentTarget.value)} />
        <small>Passed to <code>--model</code>.</small>
      </label>
      <details class="settings-advanced">
        <summary>Advanced · custom provider</summary>
        <label class="settings-field">
          <span>Environment (JSON, optional)</span>
          <textarea class="input" rows={3} value={envRaw} onInput={(e) => setEnvRaw(e.currentTarget.value)}
            placeholder='{"ANTHROPIC_BASE_URL":"https://..."}' />
        </label>
      </details>
    </EditDialog>
  );
}
