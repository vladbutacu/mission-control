import type { ComponentChildren } from "preact";

import type { StepSession } from "./step-state.js";

/** First thing on the Step view: session state, whether the operator must act, and the step actions. */
export function StepStatus({ session, children }: { session: StepSession; children?: ComponentChildren }) {
  return (
    <section
      class={`wf-step-status is-${session.kind}${session.needsAction ? " needs-action" : ""}`}
      aria-label="Step status"
    >
      <div class="wf-step-status-text" role="status">
        <strong>{session.label}</strong>
        <span class="muted">{session.detail}</span>
      </div>
      {children ? <div class="wf-settings-actions">{children}</div> : null}
    </section>
  );
}
