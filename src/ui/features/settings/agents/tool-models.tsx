import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { AgentToolConfig, ModelPoolConfig } from "../../../../core/agents/config/types.ts";
import { api } from "@ui/data/api.js";
import { confirm } from "@ui/overlays/confirm.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowSwitch } from "@ui/shared/components/edit-row.js";
import { Chip } from "../chrome.js";
import { groupByProvider, modelPoolId, poolForModel, type DetectedModel, type DetectedTool } from "./detected.js";
import { CostEffortDialog } from "./routing-preferences.js";
import { modelTag } from "./tiers.js";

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
  modelEnv: Record<string, string> = {},
  provider?: string,
  detected?: DetectedModel
): Promise<void> {
  const modelArgs = ["--model", modelId];
  if (provider) modelArgs.unshift("--provider", provider);
  await api("/api/agent-config/pools", {
    method: "PUT",
    body: JSON.stringify({
      id: `${toolId}-${provider ? `${provider}-` : ""}${slug(modelId)}`,
      toolId,
      displayName: provider ? `${displayName} (${provider})` : displayName,
      modelArgs,
      modelEnv,
      ...(detected?.description ? { profile: { version: 1, detected: { description: detected.description } } } : {}),
      ...(detected?.effortLevels?.length ? { effortSettings: { kind: "configurable", levels: detected.effortLevels } } : {}),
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

/** Text whose words never break: a model id like "codex-mini-free" wraps between words, not inside one. */
function Words({ text }: { text: string }): VNode {
  return <>{text.split(" ").map((word, index) => <>{index ? " " : null}<span class="v4-nb">{word}</span></>)}</>;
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
  return <EditRowSwitch label={`${pool.displayName} enabled`} checked={pool.enabled} disabled={busy} onChange={() => void toggle()} />;
}

/** Take a saved model out of the pool. Built-in models cannot be deleted; they are turned off with the switch. */
function RemovePoolButton({ pool }: { pool: ModelPoolConfig }): VNode | null {
  const [busy, setBusy] = useState(false);
  if (pool.builtin) return null;
  async function remove(): Promise<void> {
    const ok = await confirm({
      title: `Remove ${pool.displayName} from the pool?`,
      message: "Routing and saved pins stop using this model. You can add it again from the list.",
      confirmLabel: "Remove",
      tone: "danger"
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api(`/api/agent-config/pools/${encodeURIComponent(pool.id)}`, { method: "DELETE" });
      toast(`Removed ${pool.displayName} from the pool.`, { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to remove the model.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" class="btn btn-sm btn-ghost" disabled={busy} aria-label={`Remove ${pool.displayName} from the pool`} onClick={() => void remove()}>
      {busy ? "Removing…" : "Remove"}
    </button>
  );
}

/** A model that is in the pool: the row opens Cost & effort; the switch acts on the spot. */
export function PooledModelRow({ pool, note, chips }: { pool: ModelPoolConfig; note?: string | undefined; chips?: VNode | null | undefined }): VNode {
  const [open, setOpen] = useState(false);
  const identity = pool.identity ? `${pool.toolId} → ${pool.identity.provider}/${pool.identity.configuredModel}` : null;
  const state = pool.identity?.verificationState;
  const tag = modelTag(pool);
  const tier = pool.intelligence ?? pool.profile?.detected?.intelligence;
  const billing = pool.cost ?? (pool.tier === "free" ? "free" : "unknown");
  const source = pool.intelligence ? "Manual" : pool.profile?.detected?.evidence;
  const description = pool.profile?.description ?? pool.profile?.detected?.description;
  return (
    <>
      <EditRow
        label={pool.displayName}
        hint={<Words text={[note ?? modelPoolId(pool), identity, source, description].filter(Boolean).join(" · ")} />}
        value={<span class="v4-chips">
          <Chip>{tier ? tier[0]!.toUpperCase() + tier.slice(1) : "Unclassified"}</Chip>
          <Chip>{billing === "unknown" ? "Cost unknown" : billing[0]!.toUpperCase() + billing.slice(1)}</Chip>
          {chips}
          {state && state !== "verified" ? <span class={`settings-chip pool-verification is-${state}`} title={`Identity ${state}`}>{`Identity ${state}`}</span> : null}
          {tag ? <Chip>{tag}</Chip> : null}
        </span>}
        onOpen={() => setOpen(true)}
        aside={<><RemovePoolButton pool={pool} /><PoolSwitch pool={pool} /></>}
      />
      {open ? <CostEffortDialog pool={pool} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function DetectedModelRow({ tool, model, pools }: { tool: AgentToolConfig; model: DetectedModel; pools: ModelPoolConfig[] }): VNode {
  const pool = poolForModel(model, pools);
  const [busy, setBusy] = useState(false);
  const name = model.displayName ?? model.id;
  const provider = tool.id === "freehand" ? model.provider : undefined;
  const meta = [model.provider, model.role ? `role ${model.role}` : ""].filter(Boolean).join(" · ");
  // A verified model needs no chip; only a model the tool did not confirm says so.
  const verified = model.verification === "verified" ? null : <Chip tone="warn">{verifiedText(model)}</Chip>;
  if (pool) return <PooledModelRow pool={pool} note={`${model.id} · ${meta}`} chips={verified} />;
  async function add(): Promise<void> {
    setBusy(true);
    try {
      await addPool(tool.id, name, model.id, {}, provider, model);
      toast(`Added ${name} to the pool.`, { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to add the model.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="edit-row is-static">
      <span class="edit-row-main">
        <span class="edit-row-label">{name}</span>
        <span class="edit-row-hint"><Words text={`${model.id} · ${meta}`} /></span>
      </span>
      {verified ? <span class="edit-row-value"><span class="v4-chips">{verified}</span></span> : null}
      <button type="button" class="btn btn-sm" disabled={busy} aria-label={`Add ${name}${provider ? ` from ${provider}` : ""} to pool`} onClick={() => void add()}>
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
    return <>{detected.models.map((model) => (
      <DetectedModelRow key={`${model.provider}/${model.id}/${model.role ?? ""}`} tool={tool} model={model} pools={pools} />
    ))}</>;
  }
  return (
    <>
      <div class="settings-filter">
      <input class="input" type="search" placeholder={`Filter ${detected.models.length} models…`}
        aria-label="Filter models" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
      </div>
      {groups.map((group, index) => {
        const shown = group.models.filter(match);
        if (!shown.length) return null;
        return (
          <details key={group.provider} class="settings-group-details" open={index < 2 || Boolean(needle)}>
            <summary>{group.provider} <span class="settings-count">{shown.length}</span></summary>
            {shown.map((model) => (
              <DetectedModelRow key={model.id} tool={tool} model={model} pools={pools} />
            ))}
          </details>
        );
      })}
    </>
  );
}

/** Add a model by hand: a create dialog. Custom provider env stays one step deeper. */
export function AddModelDialog({ toolId, onClose }: { toolId: string; onClose: () => void }): VNode {
  const [displayName, setDisplayName] = useState("");
  const [modelId, setModelId] = useState("");
  const [envRaw, setEnvRaw] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create(): Promise<void> {
    if (!displayName.trim() || !modelId.trim()) {
      setError("Display name and model id are required.");
      return;
    }
    let env: Record<string, string> = {};
    if (envRaw.trim()) {
      try {
        const parsed: unknown = JSON.parse(envRaw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        env = parsed as Record<string, string>;
      } catch {
        setError('Environment must be a JSON object, e.g. {"ANTHROPIC_BASE_URL":"https://..."}');
        return;
      }
    }
    setError(null);
    setSaving(true);
    try {
      await addPool(toolId, displayName.trim(), modelId.trim(), env);
      toast(`Added model "${displayName.trim()}".`, { tone: "success" });
      refresh();
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to add model.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <EditDialog
      open
      title="Add model"
      primaryLabel="Create"
      busy={saving}
      error={error}
      dirty={Boolean(displayName || modelId || envRaw)}
      onClose={onClose}
      onSubmit={create}
      advanced={
        <EditGroup title="Custom provider">
          <EditField label="Environment (JSON, optional)" htmlFor="settings-model-env">
            <textarea id="settings-model-env" class="input" rows={3} value={envRaw}
              placeholder='{"ANTHROPIC_BASE_URL":"https://..."}' onInput={(e) => setEnvRaw(e.currentTarget.value)} />
          </EditField>
        </EditGroup>
      }
    >
      <EditField label="Display name" htmlFor="settings-model-name">
        <input id="settings-model-name" class="input" value={displayName} placeholder="GLM 5.2"
          onInput={(e) => setDisplayName(e.currentTarget.value)} />
      </EditField>
      <EditField label="Model id" htmlFor="settings-model-id">
        <input id="settings-model-id" class="input" value={modelId} placeholder="glm-5.2"
          onInput={(e) => setModelId(e.currentTarget.value)} />
      </EditField>
    </EditDialog>
  );
}
