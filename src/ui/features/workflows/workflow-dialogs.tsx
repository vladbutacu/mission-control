import { AgentOption } from "@ui/shared/components/agent-option.js";
import { useEffect, useState } from "preact/hooks";
import type { EffortLevel } from "../../../core/types.ts";
import type { WorkflowDefinition } from "../../../core/workflows/types.ts";
import { api } from "@ui/data/api.js";
import { ui } from "@ui/app/state.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EFFORT_OPTIONS, planReviewDeclaration, type PlanReviewSelection } from "./options.js";

const EMPTY_SELECTION: PlanReviewSelection = { planningStepId: "", gateStepId: "", implementationStepId: "" };

/**
 * "Workflow settings" (edit) or "New workflow" (create): name, id, start step,
 * defaults, and plan review under Advanced. Delete workflow sits lower left.
 */
export function WorkflowSettingsDialog({
  open,
  def,
  isNew,
  onClose,
  onSave,
  onDelete
}: {
  open: boolean;
  def: WorkflowDefinition;
  isNew: boolean;
  onClose: () => void;
  onSave: (next: WorkflowDefinition) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(def);
  const [planReview, setPlanReview] = useState(Boolean(def.planReview));
  const [selection, setSelection] = useState<PlanReviewSelection>(def.planReview ?? EMPTY_SELECTION);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents = (ui.data?.agents ?? []);
  const stepIds = Object.keys(draft.steps);

  useEffect(() => {
    if (!open) return;
    setDraft(def);
    setPlanReview(Boolean(def.planReview));
    setSelection(def.planReview ?? EMPTY_SELECTION);
    setError(null);
  }, [open, def]);

  function withPlanReview(): WorkflowDefinition {
    const { planReview: _omit, ...rest } = draft;
    void _omit;
    const declaration = planReview ? planReviewDeclaration(selection) : undefined;
    return declaration ? { ...rest, planReview: declaration } : rest;
  }

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const agentSelect = (role: "author" | "reviewer", label: string) => (
    <EditField label={label} htmlFor={`wf-default-${role}`}>
      <select
        id={`wf-default-${role}`}
        class="select agent-picker"
        value={draft.defaults[role]}
        onChange={(e) =>
          setDraft({
            ...draft,
            defaults: { ...draft.defaults, [role]: (e.currentTarget as HTMLSelectElement).value as WorkflowDefinition["defaults"]["author"] }
          })
        }
      >
        <option value="auto">Automatic routing</option>
        {agents.map((a) => (
          <AgentOption key={a.id} value={a.id}>{a.displayName}</AgentOption>
        ))}
      </select>
    </EditField>
  );

  const next = withPlanReview();
  return (
    <EditDialog
      open={open}
      title={isNew ? "New workflow" : `${def.name} · Workflow settings`}
      description={isNew ? "Saved as a YAML file in your workflows folder. Add stages after it is created." : `Saved to ${def.id}.yml.`}
      primaryLabel={isNew ? "Create workflow" : "Save"}
      busy={busy}
      dirty={JSON.stringify(next) !== JSON.stringify(def)}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        if (planReview && !planReviewDeclaration(selection)) {
          setError("Choose a planning, approval and implementation step for plan review, or turn it off.");
          return;
        }
        return run(() => onSave(next));
      }}
      {...(onDelete && !isNew
        ? {
            destructive: {
              label: "Delete workflow…",
              confirmText: `Delete "${def.name}"? This removes ${def.id}.yml. The default workflow cannot be deleted.`,
              confirmLabel: "Delete workflow",
              onConfirm: () => run(onDelete)
            }
          }
        : {})}
      advanced={
        <>
          <label class="connector-list-poll">
            <input type="checkbox" checked={planReview} onChange={(e) => setPlanReview((e.currentTarget as HTMLInputElement).checked)} />
            <span>Require plan approval before implementation</span>
          </label>
          {planReview
            ? ([
                ["planningStepId", "Planning step"],
                ["reviewStepId", "Automatic plan review step"],
                ["gateStepId", "Approve plan step"],
                ["implementationStepId", "Implementation step"]
              ] as const).map(([field, label]) => (
                <EditField label={label} htmlFor={`wf-plan-${field}`} key={field}>
                  <select
                    id={`wf-plan-${field}`}
                    class="select"
                    value={selection[field] ?? ""}
                    onChange={(e) => setSelection({ ...selection, [field]: (e.currentTarget as HTMLSelectElement).value })}
                  >
                    <option value="">{field === "reviewStepId" ? "None" : "Choose a step"}</option>
                    {stepIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                </EditField>
              ))
            : null}
        </>
      }
    >
      <EditGroup title="Workflow">
        <EditField label="Name" htmlFor="wf-name">
          <input id="wf-name" class="input" value={draft.name} onInput={(e) => setDraft({ ...draft, name: (e.currentTarget as HTMLInputElement).value })} />
        </EditField>
        <EditField label="Identifier" htmlFor="wf-id" hint={isNew ? "Also the file name. Lower-case letters, digits and dashes." : "Fixed after creation."}>
          <input
            id="wf-id"
            class="input"
            value={draft.id}
            disabled={!isNew}
            onInput={(e) => setDraft({ ...draft, id: (e.currentTarget as HTMLInputElement).value })}
          />
        </EditField>
        {!isNew ? (
          <EditField label="Start step" htmlFor="wf-initial">
            <select id="wf-initial" class="select" value={draft.initial} onChange={(e) => setDraft({ ...draft, initial: (e.currentTarget as HTMLSelectElement).value })}>
              {stepIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </EditField>
        ) : null}
      </EditGroup>
      <EditGroup title="Defaults" hint="Stages set to Author or Reviewer use these.">
        {agentSelect("author", "Author agent")}
        {agentSelect("reviewer", "Reviewer agent")}
        <EditField label="Default effort" htmlFor="wf-effort">
          <select
            id="wf-effort"
            class="select"
            value={draft.defaults.effort ?? ""}
            onChange={(e) => {
              const value = (e.currentTarget as HTMLSelectElement).value as EffortLevel | "";
              const { effort: _omit, ...rest } = draft.defaults;
              void _omit;
              setDraft({ ...draft, defaults: value ? { ...rest, effort: value } : rest });
            }}
          >
            <option value="">Step default</option>
            {EFFORT_OPTIONS.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </select>
        </EditField>
      </EditGroup>
    </EditDialog>
  );
}

/** "Definition (YAML)": the YAML text of the saved definition; Save parses and persists it. */
export function WorkflowYamlDialog({
  open,
  def,
  onClose,
  onSave
}: {
  open: boolean;
  def: WorkflowDefinition;
  onClose: () => void;
  onSave: (next: WorkflowDefinition) => Promise<void>;
}) {
  const [original, setOriginal] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    void api<{ yaml: string }>("/api/workflows/serialize", { method: "POST", body: JSON.stringify(def) })
      .then((res) => {
        if (cancelled) return;
        setOriginal(res?.yaml ?? "");
        setText(res?.yaml ?? "");
      })
      .catch((err: unknown) => !cancelled && setError((err as Error).message));
    return () => {
      cancelled = true;
    };
  }, [open, def]);

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const parsed = await api<{ workflow: WorkflowDefinition }>("/api/workflows/parse", {
        method: "POST",
        body: JSON.stringify({ yaml: text })
      });
      if (!parsed?.workflow) throw new Error("The YAML did not describe a workflow.");
      await onSave(parsed.workflow);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditDialog
      open={open}
      title={`${def.name} · Definition (YAML)`}
      description="The whole workflow as YAML. Saving checks it and replaces the file."
      busy={busy}
      dirty={text !== original}
      error={error}
      onClose={onClose}
      onSubmit={save}
    >
      <EditField label="YAML" htmlFor="wf-yaml">
        <textarea id="wf-yaml" class="input wf-yaml-textarea" spellcheck={false} value={text} onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)} />
      </EditField>
    </EditDialog>
  );
}
