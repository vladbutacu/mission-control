import { money } from "./values.js";
import type { ExecutionLearning } from "../../../shared/execution-learning.ts";

export function DeliveryLearning({ learning }: { learning: ExecutionLearning }) {
  const { outcomes, patterns, cohorts, evidence } = learning;
  return <section class="metrics-panel">
    <h2>Delivery outcomes</h2>
    <div class="metrics-cost">{outcomes.accepted} accepted · {outcomes.completed} completed tasks</div>
    <div class="metrics-cost">Cost per accepted outcome · <b>{outcomes.averageCost === null ? "—" : money(outcomes.averageCost)}</b>
      {" · "}{outcomes.priced}/{outcomes.accepted} priced</div>
    <div class="metrics-cost">Run time per accepted outcome · <b>{outcomes.averageElapsedMs === null ? "—" :
      Math.round(outcomes.averageElapsedMs / 1000).toLocaleString() + "s"}</b>
      {" · "}{outcomes.timed}/{outcomes.accepted} timed</div>
    <div class="metrics-cost">{evidence.operatorInterventions} operator interventions · {evidence.verificationFailures} verification failures</div>
    {patterns.length > 0 && <div>
      <h3>Repeated failures</h3>
      {patterns.map(pattern => <div key={pattern.runIds.join(",")}>{pattern.category} · {pattern.runIds.length} runs</div>)}
    </div>}
    {cohorts.length > 0 && <details><summary>Matched cohorts</summary>
      <div class="metrics-scroll" tabIndex={0} role="region" aria-label="Matched cohorts">
        <table><thead><tr><th>Workflow</th><th>Model</th><th>Effort</th><th>Complexity</th><th>Class</th>
          <th>Runs</th><th>Accepted tasks</th><th>Priced runs</th><th>Timed runs</th></tr></thead>
          <tbody>{cohorts.map(({ cohort, runs, accepted, priced, timed }) => <tr key={JSON.stringify(cohort)}>
            <td>{cohort.workflow}</td><td>{cohort.model}</td><td>{cohort.effort}</td><td>{cohort.complexity}</td>
            <td>{cohort.class}</td><td>{runs}</td><td>{accepted}</td><td>{priced}/{runs}</td><td>{timed}/{runs}</td>
          </tr>)}</tbody></table>
      </div>
    </details>}
  </section>;
}
