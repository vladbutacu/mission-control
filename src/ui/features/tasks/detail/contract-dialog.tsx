import { stepModifiesRepo } from "../../../../core/workflows/graph.ts";
import { useState } from "preact/hooks";
import { parseExecutionContract, type ExecutionContract } from "../../../../core/workflows/execution-contract.ts";
import type { HarnessTask, WorkflowSummary } from "@ui/app/types.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";

export function supportsContract(task: HarnessTask, workflow: WorkflowSummary | undefined): boolean {
  const run = task.workflowRun;
  if (!run?.executionPolicy || !workflow || workflow.id !== run.workflowId || !run.reviewPolicy) return false;
  const step = workflow.steps[run.reviewPolicy.implementationStepId];
  return !!step && stepModifiesRepo(step);
}

function lines(value: string) {
  return value.split("\n").map(line => line.trim()).filter(Boolean);
}

export function ContractDialog({ initial, onClose, onApprove, busy = false }: {
  initial?: ExecutionContract | undefined;
  onClose: () => void;
  onApprove: (contract: ExecutionContract) => void | Promise<void>;
  busy?: boolean;
}) {
  const [criteria, setCriteria] = useState(initial?.criteria ?? [{ id: "C1", description: "" }]);
  const [allowed, setAllowed] = useState(initial?.allowedPaths.join("\n") ?? "");
  const [protectedPaths, setProtected] = useState(initial?.protectedPaths.join("\n") ?? "");
  const [verification, setVerification] = useState(initial?.verification.join("\n") ?? "");
  const [exceptions, setExceptions] = useState(initial?.exceptions ?? []);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  function change(action: () => void) { action(); setDirty(true); }
  function criterion(index: number, patch: Partial<ExecutionContract["criteria"][number]>) {
    change(() => setCriteria(values => values.map((value, i) => i === index ? { ...value, ...patch } : value)));
  }
  function addCriterion() {
    let n = 1;
    while (criteria.some(value => value.id === "C" + n)) n++;
    change(() => setCriteria(values => [...values, { id: "C" + n, description: "" }]));
  }
  async function submit() {
    try {
      const contract = parseExecutionContract({
        version: 1,
        criteria: criteria.map(c => ({ id: c.id.trim(), description: c.description.trim() })),
        allowedPaths: lines(allowed), protectedPaths: lines(protectedPaths), verification: lines(verification),
        exceptions: exceptions.map(e => ({ path: e.path.trim(), reason: e.reason.trim() }))
      });
      setError("");
      await onApprove(contract);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Invalid execution contract."); }
  }
  const area = (id: string, value: string, update: (value: string) => void) =>
    <textarea id={id} class="input" rows={3} value={value}
      onInput={event => change(() => update(event.currentTarget.value))} />;
  return <EditDialog open title="Approve execution contract" primaryLabel="Approve plan and contract" busy={busy}
    dirty={dirty} error={error} onClose={onClose} onSubmit={submit}
    description="Changed paths are checked at handoff. These rules do not restrict filesystem access.">
    <EditGroup title="Acceptance criteria">
      {criteria.map((entry, index) => <div key={index}>
        <EditField label={`Criterion ${index + 1} ID`} htmlFor={`contract-id-${index}`}>
          <input id={`contract-id-${index}`} class="input" value={entry.id}
            onInput={event => criterion(index, { id: event.currentTarget.value })} />
        </EditField>
        <EditField label={`Criterion ${index + 1} description`} htmlFor={`contract-desc-${index}`}>
          <input id={`contract-desc-${index}`} class="input" value={entry.description}
            onInput={event => criterion(index, { description: event.currentTarget.value })} />
        </EditField>
        {criteria.length > 1 && <button class="btn" type="button" onClick={() =>
          change(() => setCriteria(values => values.filter((_, i) => i !== index)))}>Remove criterion {index + 1}</button>}
      </div>)}
      <button class="btn" type="button" onClick={addCriterion}>Add criterion</button>
    </EditGroup>
    <EditGroup title="Paths and checks" hint="Enter one item per line. Use repository-relative files or directories ending in /**.">
      <EditField label="Allowed paths" htmlFor="contract-allowed">{area("contract-allowed", allowed, setAllowed)}</EditField>
      <EditField label="Protected paths" htmlFor="contract-protected">{area("contract-protected", protectedPaths, setProtected)}</EditField>
      <EditField label="Required verification" htmlFor="contract-checks" hint="Use configured project check commands.">
        {area("contract-checks", verification, setVerification)}
      </EditField>
    </EditGroup>
    <EditGroup title="Exceptions">
      {exceptions.map((entry, index) => <div key={index}>
        {(["path", "reason"] as const).map(field => <EditField key={field}
          label={`Exception ${index + 1} ${field}`} htmlFor={`contract-ex-${index}-${field}`}>
          <input id={`contract-ex-${index}-${field}`} class="input" value={entry[field]}
            onInput={event => {
              const value = event.currentTarget.value;
              change(() => setExceptions(values => values.map((item, i) => i === index ? { ...item, [field]: value } : item)));
            }} />
        </EditField>)}
        <button class="btn" type="button" onClick={() =>
          change(() => setExceptions(values => values.filter((_, i) => i !== index)))}>Remove exception {index + 1}</button>
      </div>)}
      <button class="btn" type="button" onClick={() =>
        change(() => setExceptions(values => [...values, { path: "", reason: "" }]))}>Add exception</button>
    </EditGroup>
  </EditDialog>;
}
