import type { VNode } from "preact";
import { useRef, useState } from "preact/hooks";
import type { RoutingPolicyConfig } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { icon } from "@ui/shell/icons.js";
import { spendingLabel } from "./defaults-labels.js";
import { refresh } from "./job-save.js";

type Patch = (patch: Partial<HarnessSettings>, silent?: boolean) => Promise<void>;

const CHEVRON = icon("chevron-right", 14);

export function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

/** One row of a card: the whole row is a button named "Edit <label>". */
function CardRow({ label, hint, value, buttonRef, onOpen }: {
  label: string; hint: string; value: string; buttonRef: (el: HTMLButtonElement | null) => void; onOpen: () => void;
}): VNode {
  return (
    <button type="button" class="v4-row" aria-label={`Edit ${label}`} ref={buttonRef} onClick={onOpen}>
      <span class="v4-row-main">
        <span class="v4-row-label">{label}</span>
        <span class="v4-row-hint">{hint}</span>
      </span>
      <span class="v4-row-val">{value}</span>
      <span class="v4-chev" aria-hidden="true" dangerouslySetInnerHTML={{ __html: CHEVRON }} />
    </button>
  );
}

function SpendingDialog({ saved, onClose }: { saved: RoutingPolicyConfig; onClose: () => void }): VNode {
  const [draft, setDraft] = useState<RoutingPolicyConfig>(saved);
  const [saving, setSaving] = useState(false);
  async function save(): Promise<void> {
    setSaving(true);
    try {
      await api("/api/agent-config/routing-policy", { method: "PUT", body: JSON.stringify(draft) });
      refresh();
      toast("Spending preference saved.", { tone: "success" });
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save the spending preference.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }
  return (
    <EditDialog open title="Spending" description="Which models routing may pick." busy={saving}
      dirty={draft.costPreference !== saved.costPreference || draft.allowMetered !== saved.allowMetered}
      onClose={onClose} onSubmit={save}>
      <EditField label="Routing spending preference" htmlFor="settings-spending">
        <select id="settings-spending" class="select" value={draft.costPreference} onChange={(e) => {
          const costPreference = e.currentTarget.value as RoutingPolicyConfig["costPreference"];
          setDraft({ costPreference, allowMetered: costPreference !== "no-extra-spend" && draft.allowMetered });
        }}>
          <option value="balanced">Use tool preferences</option>
          <option value="included-first">Prefer free and included usage</option>
          <option value="no-extra-spend">Only use free or included models</option>
        </select>
      </EditField>
      <label class="settings-check">
        <input type="checkbox" checked={draft.allowMetered} disabled={draft.costPreference === "no-extra-spend"}
          onChange={(e) => setDraft({ ...draft, allowMetered: e.currentTarget.checked })} />
        <span>Allow metered usage</span>
      </label>
    </EditDialog>
  );
}

function RunWarningsDialog({ settings, applyPatch, onClose }: { settings: HarnessSettings; applyPatch: Patch; onClose: () => void }): VNode {
  const { staleMs, longRunMs } = settings.activityThresholds;
  const [stale, setStale] = useState(minutes(staleMs));
  const [longRun, setLongRun] = useState(minutes(longRunMs));
  const [error, setError] = useState<string | null>(null);
  return (
    <EditDialog open title="Run warnings" description="When a running task is flagged in the UI." error={error}
      dirty={stale !== minutes(staleMs) || longRun !== minutes(longRunMs)}
      onClose={onClose}
      onSubmit={async () => {
        if (!(stale >= 1) || !(longRun >= 2)) {
          setError("The no-activity warning needs at least 1 minute and the long-running warning at least 2.");
          return;
        }
        await applyPatch({ activityThresholds: { staleMs: Math.floor(stale) * 60_000, longRunMs: Math.floor(longRun) * 60_000 } }, false);
        onClose();
      }}>
      <EditField label="No-activity warning (minutes)" htmlFor="settings-stale"
        hint="Minutes without agent output before the UI marks a running task as stale.">
        <input id="settings-stale" class="input" type="number" min={1} step={1} value={stale}
          onInput={(e) => setStale(Number(e.currentTarget.value))} />
      </EditField>
      <EditField label="Long-running warning (minutes)" htmlFor="settings-long-run"
        hint="Minutes a single turn may run before the UI flags it as unusually long.">
        <input id="settings-long-run" class="input" type="number" min={2} step={1} value={longRun}
          onInput={(e) => setLongRun(Number(e.currentTarget.value))} />
      </EditField>
    </EditDialog>
  );
}

/** Row 2: Spending and Run warnings on the same two-column grid as the tier cards. */
export function SpendingAndWarnings({ settings, policy, applyPatch }: {
  settings: HarnessSettings; policy: RoutingPolicyConfig | undefined; applyPatch: Patch;
}): VNode {
  const saved = policy ?? { costPreference: "balanced", allowMetered: false };
  const [open, setOpen] = useState<"spend" | "warn" | null>(null);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  const close = (row: string) => () => {
    setOpen(null);
    requestAnimationFrame(() => buttons.current[row]?.focus());
  };
  const { staleMs, longRunMs } = settings.activityThresholds;
  return (
    <>
      <div class="v4-two v4-row2">
        <section class="v4-sec">
          <header class="v4-sec-head">
            <h3 class="v4-sec-title">Spending</h3>
            <p class="v4-sec-desc">Which models routing may pick.</p>
          </header>
          <div class="v4-card v4-rows">
            <CardRow label="Allowed models" hint="Free, included or metered usage" value={spendingLabel(saved)}
              buttonRef={(el) => { buttons.current["spend"] = el; }} onOpen={() => setOpen("spend")} />
          </div>
        </section>
        <section class="v4-sec">
          <header class="v4-sec-head">
            <h3 class="v4-sec-title">Run warnings</h3>
            <p class="v4-sec-desc">When a running task is flagged in the UI.</p>
          </header>
          <div class="v4-card v4-rows">
            <CardRow label="No-activity warning" hint="Minutes without agent output" value={`${minutes(staleMs)} min`}
              buttonRef={(el) => { buttons.current["stale"] = el; }} onOpen={() => setOpen("warn")} />
            <CardRow label="Long-running warning" hint="Minutes one turn may run" value={`${minutes(longRunMs)} min`}
              buttonRef={(el) => { buttons.current["long"] = el; }} onOpen={() => setOpen("warn")} />
          </div>
        </section>
      </div>
      {open === "spend" ? <SpendingDialog saved={saved} onClose={close("spend")} /> : null}
      {open === "warn" ? <RunWarningsDialog settings={settings} applyPatch={applyPatch} onClose={close("stale")} /> : null}
    </>
  );
}
