import { useEffect, useState } from "preact/hooks";

import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { icon } from "@ui/shell/icons.js";
import {
  browserNotificationController,
  type BrowserNotificationState
} from "./browser-notifications.js";

export type AlertsView = "hidden" | "on" | "off" | "blocked";

/** Which switch state to draw. Pure, so tests pin every permission case. */
export function alertsView(state: BrowserNotificationState): AlertsView {
  if (state.permission === "unsupported") return "hidden";
  if (!state.coordinationAvailable || state.permission === "denied") return "blocked";
  return state.enabled ? "on" : "off";
}

function BlockedDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [checking, setChecking] = useState(false);
  return (
    <EditDialog
      open={open}
      title="Desktop alerts are blocked"
      primaryLabel="Check again"
      busy={checking}
      onClose={onClose}
      onSubmit={async () => {
        setChecking(true);
        await browserNotificationController.enable();
        setChecking(false);
        if (alertsView(browserNotificationController.getState()) !== "blocked") onClose();
      }}
    >
      <ol class="alerts-steps">
        <li>Open the lock icon in the address bar.</li>
        <li>Set Notifications to Allow.</li>
        <li>Come back and press Check again.</li>
      </ol>
    </EditDialog>
  );
}

/** Desktop alerts: a switch for the state, the word On or Off beside it, and a Fix button when the browser blocks them. */
export function NotificationControl() {
  const [state, setState] = useState(browserNotificationController.getState());
  const [dialog, setDialog] = useState(false);
  useEffect(() => browserNotificationController.subscribe(setState), []);

  const view = alertsView(state);
  if (view === "hidden") return null;
  const blocked = view === "blocked";

  return (
    <div class="alerts">
      <span class="alerts-label" id="alerts-label">Desktop alerts</span>
      <button
        type="button"
        role="switch"
        class="alerts-switch"
        aria-labelledby="alerts-label"
        aria-checked={view === "on"}
        aria-disabled={blocked}
        onClick={() => {
          if (blocked) setDialog(true);
          else if (view === "on") browserNotificationController.disable();
          else void browserNotificationController.enable();
        }}
      >
        <span class="alerts-knob">{blocked ? <span class="icon-slot" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon("lock", 11) }} /> : null}</span>
      </button>
      {blocked ? (
        <button type="button" class="btn btn-ghost alerts-fix" onClick={() => setDialog(true)}>
          Blocked<span class="alerts-fix-x"> in browser</span> · Fix
        </button>
      ) : (
        <span class={`alerts-state${view === "on" ? " is-on" : ""}`} aria-hidden="true">{view === "on" ? "On" : "Off"}</span>
      )}
      {blocked ? <BlockedDialog open={dialog} onClose={() => setDialog(false)} /> : null}
    </div>
  );
}
