import { useState } from "preact/hooks";
import type { HarnessTask } from "@ui/app/types.js";
import { api } from "@ui/data/api.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { BudgetFields } from "@ui/shared/components/budget-fields.js";
import { budgetDraft, parseBudgetDraft } from "@ui/shared/budget-draft.js";

export function BudgetDialog({ task, close }: { task: HarnessTask; close: () => void }) {
  const [draft, setDraft] = useState(() => budgetDraft(task.executionBudget?.policy));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true);
    try {
      const policy = parseBudgetDraft(draft);
      await api(`/api/tasks/${encodeURIComponent(task.id)}/execution-budget`, {
        method: "POST", body: JSON.stringify({ policy, reason })
      });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
      close();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update the budget."); }
    finally { setBusy(false); }
  }
  return <EditDialog open title={task.executionBudget ? "Edit execution budget" : "Set execution budget"} primaryLabel="Save budget" busy={busy} dirty
    error={error} onClose={close} onSubmit={save}>
    <BudgetFields draft={draft} onChange={setDraft} prefix="task-budget-" />
    <EditField label="Reason for change" htmlFor="task-budget-reason">
      <textarea id="task-budget-reason" class="input" value={reason} onInput={event => setReason(event.currentTarget.value)} />
    </EditField>
  </EditDialog>;
}
