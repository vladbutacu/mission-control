import { AgentOption } from "@ui/shared/components/agent-option.js";
import { missionControlFirst } from "@ui/shared/agent-options.js";
import { useEffect, useState } from "preact/hooks";
import type { EffortLevel } from "../../../core/types.ts";
import type { WorkflowDefinition, WorkflowStepAgent, WorkflowStepApproval, WorkflowStepKind } from "../../../core/workflows/types.ts";
import type { ToolExtension } from "../../../core/agents/extensions/types.ts";
import { ui } from "@ui/app/state.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { ExtensionPicker } from "../extensions/picker.js";
import { changeKind, patchStep, removeStep } from "./definition.js";
import {
  APPROVAL_OPTIONS,
  EFFORT_OPTIONS,
  STEP_AGENT_ROLES,
  WORKFLOW_KINDS,
  approvalChangePatch,
  kindLabel,
  type StepPatch
} from "./options.js";

/**
 * "Stage: <id>" dialog. Edits one step on a draft copy of the definition;
 * Save hands the whole definition to `onSave`, which persists it.
 */
export function StageDialog({
  def,
  stepId,
  isNew = false,
  onClose,
  onSave
}: {
  def: WorkflowDefinition;
  stepId: string | null;
  /** A step added by "Add step": Cancel drops it, the primary says "Add step". */
  isNew?: boolean;
  onClose: () => void;
  onSave: (next: WorkflowDefinition) => Promise<void>;
}) {
  const [draft, setDraft] = useState(def);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents = missionControlFirst(ui.data?.agents ?? []);
  const extensions: ToolExtension[] = ui.data?.agentExtensions?.extensions ?? [];

  useEffect(() => {
    setDraft(def);
    setError(null);
  }, [def, stepId]);

  const step = stepId ? draft.steps[stepId] : undefined;
  const others = Object.keys(draft.steps).filter((id) => id !== stepId);
  const patch = (p: StepPatch): void => {
    if (stepId) setDraft((d) => patchStep(d, stepId, p));
  };
  const isTerminal = step?.kind === "terminal";
  const hasParallel = Boolean(step?.parallel);
  const branchEntries = step?.branch ? Object.entries(step.branch) : [];

  function setBranch(branch: Record<string, string>): void {
    patch(Object.keys(branch).length ? { branch } : { branch: undefined });
  }

  async function persist(next: WorkflowDefinition): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onSave(next);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const sid = stepId ?? "stage";

  return (
    <EditDialog
      open={Boolean(step)}
      title={`Stage: ${sid}`}
      description="What this stage does, who runs it and where the flow goes next. Saving updates the workflow file."
      primaryLabel={isNew ? "Add step" : "Save"}
      busy={busy}
      dirty={isNew || JSON.stringify(draft) !== JSON.stringify(def)}
      error={error}
      onClose={onClose}
      onSubmit={() => persist(draft)}
      {...(!isNew && stepId
        ? {
            destructive: {
              label: "Remove step…",
              confirmText: `Remove ${sid}? Edges that point at it are removed too.`,
              confirmLabel: "Remove step",
              onConfirm: () => persist(removeStep(draft, stepId))
            }
          }
        : {})}
      advanced={
        step ? (
          <>
            {step.agent !== "none" ? (
              <EditField label="Minimum reasoning class" htmlFor={`${sid}-reasoning`}>
                <select
                  id={`${sid}-reasoning`}
                  class="select"
                  value={step.minimumReasoningClass ?? ""}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    patch({ minimumReasoningClass: value === "standard" || value === "advanced" ? value : undefined });
                  }}
                >
                  <option value="">Stage default</option>
                  <option value="standard">Standard</option>
                  <option value="advanced">Advanced</option>
                </select>
              </EditField>
            ) : null}
            <EditField label="Skill" htmlFor={`${sid}-skill`} hint="A skill name the agent loads for this stage.">
              <input
                id={`${sid}-skill`}
                class="input"
                type="text"
                value={step.skill ?? ""}
                placeholder="skill name"
                onInput={(e) => patch({ skill: (e.currentTarget as HTMLInputElement).value || undefined })}
              />
            </EditField>
            <ExtensionPicker
              selectedIds={step.extensions ?? []}
              extensions={extensions}
              onChange={(ids) => patch(ids ? { extensions: ids } : { extensions: undefined })}
            />
            {!isTerminal && !hasParallel ? (
              <div class="wf-branch">
                <div class="wf-branch-head">
                  <span class="edit-field-label">Branch rules</span>
                  <button
                    class="btn btn-sm"
                    type="button"
                    onClick={() => setBranch({ ...(step.branch ?? {}), passed: others[0] ?? "" })}
                  >
                    Add rule
                  </button>
                </div>
                {branchEntries.map(([event, target]) => (
                  <div class="wf-branch-row" key={event}>
                    <input
                      class="input wf-branch-event"
                      type="text"
                      value={event}
                      aria-label="Branch event"
                      placeholder="event"
                      onInput={(e) => {
                        const renamed = (e.currentTarget as HTMLInputElement).value;
                        const next: Record<string, string> = { ...(step.branch ?? {}) };
                        delete next[event];
                        if (renamed) next[renamed] = target;
                        setBranch(next);
                      }}
                    />
                    <select
                      class="select"
                      value={target}
                      aria-label={`Target for ${event}`}
                      onChange={(e) => {
                        const next: Record<string, string> = { ...(step.branch ?? {}) };
                        const value = (e.currentTarget as HTMLSelectElement).value;
                        if (value) next[event] = value;
                        else delete next[event];
                        setBranch(next);
                      }}
                    >
                      <option value="">(none)</option>
                      {others.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            ) : null}
            {hasParallel || step.join ? <p class="edit-field-hint">Parallel branches and joins are edited in the YAML definition.</p> : null}
          </>
        ) : null
      }
    >
      {step && stepId ? (
        <>
          <EditGroup title="What it does">
            <EditField label="Kind" htmlFor={`${sid}-kind`}>
              <select
                id={`${sid}-kind`}
                class="select"
                value={step.kind}
                onChange={(e) => setDraft((d) => changeKind(d, stepId, (e.currentTarget as HTMLSelectElement).value as WorkflowStepKind))}
              >
                {WORKFLOW_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kindLabel(kind)}
                  </option>
                ))}
              </select>
            </EditField>
            {!isTerminal && !hasParallel ? (
              <EditField label="Next step" htmlFor={`${sid}-next`}>
                <select
                  id={`${sid}-next`}
                  class="select"
                  value={step.next ?? ""}
                  onChange={(e) => {
                    const value = (e.currentTarget as HTMLSelectElement).value;
                    patch(value ? { next: value } : { next: undefined });
                  }}
                >
                  <option value="">(none)</option>
                  {others.map((target) => (
                    <option key={target} value={target}>
                      {target}
                    </option>
                  ))}
                </select>
              </EditField>
            ) : null}
          </EditGroup>
          <EditGroup title="Who runs it">
            <EditField label="Agent" htmlFor={`${sid}-agent`}>
              <select
                id={`${sid}-agent`}
                class="select agent-picker"
                value={step.agent}
                onChange={(e) => patch({ agent: (e.currentTarget as HTMLSelectElement).value as WorkflowStepAgent })}
              >
                {STEP_AGENT_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {role === "none" ? "None" : role === "author" ? "Author (workflow default)" : "Reviewer (workflow default)"}
                  </option>
                ))}
                {agents.map((a) => (
                  <AgentOption key={a.id} value={a.id}>{a.displayName}</AgentOption>
                ))}
              </select>
            </EditField>
            <EditField label="Effort" htmlFor={`${sid}-effort`}>
              <select
                id={`${sid}-effort`}
                class="select"
                value={step.effort ?? ""}
                onChange={(e) => {
                  const value = (e.currentTarget as HTMLSelectElement).value as EffortLevel | "";
                  patch(value ? { effort: value } : { effort: undefined });
                }}
              >
                <option value="">Workflow default</option>
                {EFFORT_OPTIONS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </EditField>
          </EditGroup>
          <EditGroup title="Approval">
            <EditField label="Approval" htmlFor={`${sid}-approval`} hint="Required: a person approves. Discretionary: the agent may ask. None: runs on.">
              <select
                id={`${sid}-approval`}
                class="select"
                value={step.approval}
                onChange={(e) => patch(approvalChangePatch(step.approval, (e.currentTarget as HTMLSelectElement).value as WorkflowStepApproval))}
              >
                {APPROVAL_OPTIONS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </EditField>
            {step.approval === "discretionary" ? (
              <EditField label="When the agent does not decide" htmlFor={`${sid}-fallback`}>
                <select
                  id={`${sid}-fallback`}
                  class="select"
                  value={step.approvalFallback ?? "required"}
                  onChange={(e) => patch({ approvalFallback: (e.currentTarget as HTMLSelectElement).value as "required" | "none" })}
                >
                  <option value="required">Keep required</option>
                  <option value="none">Allow workflow policy</option>
                </select>
              </EditField>
            ) : null}
          </EditGroup>
        </>
      ) : null}
    </EditDialog>
  );
}
