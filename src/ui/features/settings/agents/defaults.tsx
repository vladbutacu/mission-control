import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { ui } from "@ui/app/state.js";
import { icon } from "@ui/shell/icons.js";
import { Exceptions } from "./exceptions.js";
import { SpendingAndWarnings } from "./settings-rows.js";
import { TierCards } from "./tier-cards.js";
import { aiJobs, isException } from "./tiers.js";
import { settingsHref } from "../sections.js";

type Patch = (patch: Partial<HarnessSettings>, silent?: boolean) => Promise<void>;

/** From this width the page has room for Advanced to start open. */
const WIDE_SCREEN = 1700;

/** Agents → Defaults & exceptions: two tiers, spending and run warnings, then Advanced exceptions. */
export function AgentDefaults({ settings, applyPatch }: { settings: HarnessSettings; applyPatch: Patch }): VNode | null {
  const config = ui.data?.agentConfig;
  const [advanced, setAdvanced] = useState<boolean>(() => typeof window !== "undefined" && window.innerWidth >= WIDE_SCREEN);
  if (!config) return null;
  const count = aiJobs(ui.data?.autonomyJobs, settings).filter((job) => isException(settings, job.key)).length;
  return (
    <div class="v4-wrap">
      <section class="v4-sec">
        <header class="v4-sec-head">
          <h3 class="v4-sec-title">Defaults</h3>
          <p class="v4-sec-desc">Every job runs on one of two agents. Pick a job's agent only if it must differ.</p>
        </header>
        <TierCards settings={settings} config={config} applyPatch={applyPatch} />
      </section>
      <SpendingAndWarnings settings={settings} policy={config.routingPolicy} applyPatch={applyPatch} />
      <div class="v4-advwrap">
        <details class="v4-adv" open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
          <summary>
            <span class="v4-sum-chev" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon("chevron-down", 14) }} />
            <span class="v4-sum-title">Advanced</span>
            <span class="v4-count" aria-label={`${count} exceptions`}>Exceptions ({count})</span>
            <span class="v4-sum-note">Jobs set differently from their agent</span>
          </summary>
          <Exceptions settings={settings} config={config} />
        </details>
        <p class="v4-wf">
          Workflow steps pick their own agent on the <a href={settingsHref("workflows")}>Workflows page</a>. A step you set there wins over this page.
        </p>
      </div>
    </div>
  );
}
