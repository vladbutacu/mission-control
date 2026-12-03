import { useState } from "preact/hooks";
import type { WorkflowDefinition } from "../../../core/workflows/types.ts";
import type { AgentConfigBundle } from "../../../core/agents/config/types.ts";
import { api, apiWithHeaders } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import type { HarnessTask, WorkflowSummary } from "@ui/app/types.js";
import { CatalogNotice, useGuardedLoad } from "@ui/shared/components/catalog-controls.js";
import { EditRow, EditRowList } from "@ui/shared/components/edit-row.js";
import { WorkflowCanvas } from "../tasks/detail/workflow/canvas.js";
import { addStep } from "./definition.js";
import { kindLabel } from "./options.js";
import { StageDialog } from "./stage-dialog.js";
import { WorkflowStepOverrides } from "./step-overrides.js";
import { WorkflowSettingsDialog, WorkflowYamlDialog } from "./workflow-dialogs.js";

/** Stub task for the read-only preview canvas (no live run → all steps upcoming). */
const PREVIEW_TASK = { id: "workflow-preview" } as unknown as HarnessTask;

interface Loaded {
  def: WorkflowDefinition;
  revision: string;
}

function agentLabel(summary: WorkflowSummary, agent: string): string {
  if (agent === "none") return "no agent";
  if (agent === "author" || agent === "reviewer") {
    const value = summary.defaults[agent];
    return `${agent} (${value === "auto" ? "automatic" : value})`;
  }
  return agent;
}

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

export function WorkflowDetail({
  summary,
  config,
  onDeleted
}: {
  summary: WorkflowSummary;
  config?: AgentConfigBundle;
  onDeleted: () => void;
}) {
  const [tab, setTab] = useState<"flow" | "steps">("flow");
  const [reload, setReload] = useState(0);
  const [stage, setStage] = useState<{ id: string; def: WorkflowDefinition; isNew: boolean } | null>(null);
  const [dialog, setDialog] = useState<null | "settings" | "yaml">(null);
  const loaded = useGuardedLoad<Loaded>(`${summary.id}#${reload}`, async () => {
    const res = await apiWithHeaders<WorkflowDefinition>(`/api/workflows/${encodeURIComponent(summary.id)}`);
    const revision = res.headers.get("etag");
    if (!res.data || !revision) throw new Error("The server sent no revision for this workflow. Reload and try again.");
    return { def: res.data, revision };
  });
  const ready = loaded.status === "ready" && loaded.data ? loaded.data : null;

  async function save(next: WorkflowDefinition): Promise<void> {
    if (!ready) throw new Error("Reload this workflow before saving it.");
    await api(`/api/workflows/${encodeURIComponent(ready.def.id)}`, {
      method: "PUT",
      headers: { "if-match": ready.revision },
      body: JSON.stringify(next)
    });
    toast("Workflow saved.", { tone: "success" });
    setStage(null);
    setDialog(null);
    setReload((n) => n + 1);
    refresh();
  }

  async function remove(): Promise<void> {
    if (!ready) throw new Error("Reload this workflow before deleting it.");
    await api(`/api/workflows/${encodeURIComponent(ready.def.id)}`, { method: "DELETE", headers: { "if-match": ready.revision } });
    toast("Workflow deleted.");
    setDialog(null);
    onDeleted();
    refresh();
  }

  function openStage(id: string): void {
    if (ready) setStage({ id, def: ready.def, isNew: false });
  }

  return (
    <div class="catalog-detail-inner">
      {loaded.status === "error" ? (
        // The list holds no per-row load state here, so the notice always tops the detail (directly under the list when stacked).
        <CatalogNotice title={`Could not load ${summary.name} for editing.`} message={loaded.error} onRetry={loaded.retry} />
      ) : null}
      <header class="catalog-id-head">
        <div class="catalog-id-text">
          <div class="catalog-id-title-row">
            <h2 class="catalog-id-title">{summary.name}</h2>
            <span class="catalog-badge">{summary.stepIds.length} steps</span>
          </div>
          <p class="catalog-id-account">
            <code>{summary.id}</code> · Starts at <code>{summary.initial}</code>
          </p>
        </div>
      </header>

      <div class="wf-detail-tabs" role="tablist" aria-label="Workflow views">
        <button type="button" role="tab" class={`wf-tab${tab === "flow" ? " active" : ""}`} aria-selected={tab === "flow"} onClick={() => setTab("flow")}>
          Flow
        </button>
        <button type="button" role="tab" class={`wf-tab${tab === "steps" ? " active" : ""}`} aria-selected={tab === "steps"} onClick={() => setTab("steps")}>
          Per-step agents &amp; models
        </button>
      </div>

      {tab === "flow" ? (
        <div role="tabpanel" aria-label="Flow">
          <section class="edit-row-section">
            <div class="edit-row-section-head">
              <div>
                <h3 class="edit-row-section-title">Flow</h3>
                <p class="edit-row-section-desc">Click a stage to edit it.</p>
              </div>
              <div class="edit-row-section-actions">
                <button
                  class="btn btn-sm"
                  type="button"
                  disabled={!ready}
                  onClick={() => {
                    if (!ready) return;
                    const added = addStep(ready.def);
                    setStage({ id: added.id, def: added.def, isNew: true });
                  }}
                >
                  Add step
                </button>
              </div>
            </div>
            <div class="wf-detail-canvas wf-canvas-viewport">
              <WorkflowCanvas task={PREVIEW_TASK} workflow={summary} selectedStepId={stage?.id ?? null} onSelectStep={openStage} />
            </div>
          </section>

          <EditRowList title="Stages">
            {summary.stepIds.map((id) => {
              const step = summary.steps[id];
              if (!step) return null;
              return (
                <EditRow
                  key={id}
                  label={id}
                  mono
                  hint={kindLabel(step.kind)}
                  value={`${agentLabel(summary, step.agent)} · approval ${step.approval}`}
                  disabled={!ready}
                  onOpen={() => openStage(id)}
                />
              );
            })}
          </EditRowList>

          <EditRowList title="Workflow">
            <EditRow
              label="Workflow settings"
              hint="Name, start step, default agents and effort, plan review."
              value={summary.defaults.author === "auto" ? "Automatic routing" : summary.defaults.author}
              disabled={!ready}
              onOpen={() => setDialog("settings")}
            />
            <EditRow label="Definition (YAML)" hint="The whole workflow as text." value={`${summary.id}.yml`} disabled={!ready} onOpen={() => setDialog("yaml")} />
          </EditRowList>
        </div>
      ) : (
        <div role="tabpanel" aria-label="Per-step agents and models">
          {config ? <WorkflowStepOverrides key={summary.id} config={config} workflow={summary} /> : <p class="catalog-empty">Agent settings are still loading.</p>}
        </div>
      )}

      {ready ? (
        <>
          <StageDialog
            def={stage?.def ?? ready.def}
            stepId={stage?.id ?? null}
            isNew={stage?.isNew ?? false}
            onClose={() => setStage(null)}
            onSave={save}
          />
          <WorkflowSettingsDialog open={dialog === "settings"} def={ready.def} isNew={false} onClose={() => setDialog(null)} onSave={save} onDelete={remove} />
          <WorkflowYamlDialog open={dialog === "yaml"} def={ready.def} onClose={() => setDialog(null)} onSave={save} />
        </>
      ) : null}
    </div>
  );
}
