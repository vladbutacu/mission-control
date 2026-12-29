import { useEffect, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { ui } from "@ui/app/state.js";
import type { HarnessTask } from "@ui/app/types.js";

type Case = { id: string; sourceRunId: string };
type Preparation = { cases: Case[]; baseline: string; model: string; effort: string; isolation: string; criteria: string; budget: { attempts?: number; elapsedMs?: number } };
type Evaluation = { id: string; state: string; mode: string; grade: string; baseline: string; candidate: string; model: string; effort: string; isolation: string; budget: { attempts?: number; elapsedMs?: number };
  projectId: string; interruption?: string; caseIds: string[]; base: Array<{ caseId: string; passed: boolean; failures: number; interventions: number; retries: number; elapsedMs: number; cost: number | null }>;
  next: Array<{ caseId: string; passed: boolean; failures: number; interventions: number; retries: number; elapsedMs: number; cost: number | null }> };
const sourceRuns = (task: HarnessTask) => /Evidence runs:\s*([^\n]+)/i.exec(task.description)?.[1]?.split(",").map(id => id.trim()).filter(Boolean) ?? [];

export function SkillEvaluation({ task }: { task: HarnessTask }) {
  const target = /Target:\*{0,2}\s*`?skills\/([a-z][a-z0-9-]*)\/SKILL\.md`?/i.exec(task.description)?.[1];
  const [projectId, setProject] = useState("");
  const [candidate, setCandidate] = useState("");
  const [cases, setCases] = useState<Case[]>([]);
  const [preparation, setPreparation] = useState<Omit<Preparation, "cases">>();
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<Evaluation>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!target || !sourceRuns(task).length) return;
    let active = true;
    const refresh = () => void api<Evaluation>(`/api/proposals/${task.id}/skill-evaluation`).then(row => {
      if (!active || !row) return;
      setResult(row);
      setProject(row.projectId);
      setCandidate(row.candidate);
      setRunning(row.state === "running");
    }).catch(() => undefined);
    refresh();
    if (!running) return () => { active = false; };
    const timer = setInterval(refresh, 2500);
    return () => { active = false; clearInterval(timer); };
  }, [task.id, running]);
  if (!target || !sourceRuns(task).length) return null;
  async function prepare() {
    setBusy(true); setError("");
    try {
      const answer = await api<Preparation>(`/api/proposals/${task.id}/skill-evaluation/prepare`, {
        method: "POST", body: JSON.stringify({ projectId, candidate, caseIds: [] })
      });
      setCases(answer?.cases ?? []); setSelected(answer?.cases.map(item => item.id) ?? []); if (answer) setPreparation(answer); setResult(undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not prepare evaluation."); }
    finally { setBusy(false); }
  }
  async function start() {
    setBusy(true); setError("");
    try {
      const response = await api<Evaluation>(`/api/proposals/${task.id}/skill-evaluation`, {
        method: "POST", body: JSON.stringify({ projectId, candidate, caseIds: selected })
      });
      setResult(response && response.caseIds ? response : undefined);
      setRunning(response?.state === "running");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Evaluation failed."); }
    finally { setBusy(false); }
  }
  async function decide(action: "adopt" | "rollback") {
    if (!result) return;
    setBusy(true); setError("");
    try {
      setResult((await api<Evaluation>(`/api/proposals/${task.id}/skill-evaluation/${action}`, {
        method: "POST", body: JSON.stringify({ projectId, candidate, caseIds: result.caseIds, evaluationId: result.id })
      })) ?? undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Decision failed."); }
    finally { setBusy(false); }
  }
  return <section class="catalog-notice" aria-label="Held out skill evaluation">
    <h2>Evaluate proposed skill</h2>
    <p>Run a matched baseline and candidate on protected tasks. The model receives one task and skill at a time. Expected checks stay private. Each attempt uses the selected project’s approved isolation and budget.</p>
    <label>Project with approved isolation and a task budget
      <select value={projectId} onChange={event => { setProject(event.currentTarget.value); setCases([]); setPreparation(undefined); setResult(undefined); }}>
        <option value="">Choose project</option>
        {ui.data?.projects?.filter(row => row.status === "active" && row.executionBudget).map(row =>
          <option value={row.id} key={row.id}>{row.name}</option>)}
      </select>
    </label>
    <label>Candidate skill document<textarea value={candidate} maxLength={65536} onInput={event => {
      setCandidate(event.currentTarget.value); setCases([]); setPreparation(undefined); setResult(undefined);
    }} /></label>
    <button disabled={busy || !!task.resolution || !projectId || !candidate.trim()} onClick={() => void prepare()}>Review held out sample</button>
    {preparation && <><p>Current binding is the baseline document shown below. Model {preparation.model} · {preparation.effort} effort. Budget {preparation.budget.attempts ?? "unknown"} attempts · {preparation.budget.elapsedMs ?? "unknown"} ms. Isolation {preparation.isolation.slice(0, 12)}.</p><details><summary>Current binding</summary><pre>{preparation.baseline}</pre></details>
      <p>Success criteria · {preparation.criteria}</p></>}
    {cases.length > 0 && <fieldset disabled={busy}><legend>Protected tasks</legend>
      {cases.map(item => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)} onChange={event =>
        setSelected(event.currentTarget.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />
        {item.id} · from {item.sourceRunId}</label>)}
      <button disabled={busy || !!task.resolution || selected.length < 2} onClick={() => void start()}>Run matched evaluation</button>
    </fieldset>}
    {running && <p role="status">Evaluation running in the isolated workspace…</p>}
    {result && result.caseIds.length > 0 && <div role="status"><b>{result.state} · {result.grade} · {result.mode} evaluation · {result.caseIds.length} cases</b>
      <p>{result.model} · {result.effort} · {result.caseIds.length} matched cases. Isolation {result.isolation.slice(0, 12)}. Budget {result.budget.attempts ?? "unknown"} attempts · {result.budget.elapsedMs ?? "unknown"} ms.</p><p>Candidate adoption requires complete cases, no regressions, and current proposal, model, permissions and isolation. Cost is reported as unavailable when the provider does not supply it. {result.interruption && `Stopped: ${result.interruption}.`}</p>
      <div class="task-usage-table-wrap" role="region" aria-label="Case comparisons" tabIndex={0}>
      <table><thead><tr><th>Case</th><th>Baseline result</th><th>Baseline interventions</th><th>Baseline retries</th><th>Baseline time</th><th>Baseline cost</th><th>Candidate result</th><th>Candidate interventions</th><th>Candidate retries</th><th>Candidate time</th><th>Candidate cost</th></tr></thead>
        <tbody>{result.caseIds.map(id => { const before = result.base.find(row => row.caseId === id); const after = result.next.find(row => row.caseId === id); return <tr key={id}><th>{id}</th>
          <td>{before ? before.passed ? "Pass" : `${before.failures} failed` : "Incomplete"}</td><td>{before?.interventions ?? "Unknown"}</td><td>{before?.retries ?? "Unknown"}</td>
          <td>{before ? `${before.elapsedMs} ms` : "Unknown"}</td><td>{before?.cost === null || !before ? "Unknown" : `$${before.cost}`}</td>
          <td>{after ? after.passed ? "Pass" : `${after.failures} failed` : "Incomplete"}</td><td>{after?.interventions ?? "Unknown"}</td><td>{after?.retries ?? "Unknown"}</td>
          <td>{after ? `${after.elapsedMs} ms` : "Unknown"}</td><td>{after?.cost === null || !after ? "Unknown" : `$${after.cost}`}</td></tr>; })}</tbody></table></div>
      {result.state === "complete" && result.grade === "improved" && <button disabled={busy} onClick={() => void decide("adopt")}>Adopt candidate</button>}
      {(result.state === "adopted" || result.state === "adopting") && <button disabled={busy} onClick={() => void decide("rollback")}>Restore previous skill</button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
