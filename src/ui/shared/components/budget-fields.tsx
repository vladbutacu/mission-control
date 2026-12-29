import { EditField } from "./edit-dialog.js";
import type { BudgetDraft } from "../budget-draft.ts";

export function BudgetFields({ draft, onChange, prefix }: {
  draft: BudgetDraft; onChange: (draft: BudgetDraft) => void; prefix: string;
}) {
  const fields = [
    ["minutes", "Elapsed time (minutes)"], ["attempts", "Total attempts"],
    ["rounds", "Review and remediation rounds"], ["meteredUsd", "Reported metered spend (USD)"]
  ] as const;
  return <>
    {fields.map(([key, label]) => <EditField key={key} label={label} htmlFor={prefix + key}>
      <input id={prefix + key} class="input" type="number" min={key === "rounds" ? 0 : 0.000001}
        step={key === "attempts" || key === "rounds" ? 1 : "any"} value={draft[key]}
        onInput={event => onChange({ ...draft, [key]: event.currentTarget.value })} />
    </EditField>)}
    <EditField label="Unknown metered cost" htmlFor={prefix + "unknownCost"}
      hint="Spend is checked after a turn. Provider charges can exceed the limit.">
      <select id={prefix + "unknownCost"} class="select" value={draft.unknownCost}
        onChange={event => onChange({ ...draft, unknownCost: event.currentTarget.value as BudgetDraft["unknownCost"] })}>
        <option value="block">Block further turns</option>
        <option value="allow">Allow further turns</option>
      </select>
    </EditField>
  </>;
}
