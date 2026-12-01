import { useEffect, useState } from "preact/hooks";

import {
  browserNotificationController,
  type BrowserNotificationState
} from "./browser-notifications.js";

export function notificationStatusText(state: BrowserNotificationState): string {
  if (state.permission === "unsupported") return "Browser notifications are unavailable.";
  if (!state.coordinationAvailable) return "Cross-tab notification locking is unavailable. Use the in-app attention list.";
  if (state.permission === "denied") return "Notifications are blocked in browser settings.";
  if (state.enabled) return "Only when the app is in the background.";
  return "Browser notifications are off.";
}

export function NotificationControl() {
  const [state, setState] = useState(browserNotificationController.getState());

  useEffect(() => browserNotificationController.subscribe(setState), []);

  const blocked = !state.coordinationAvailable || state.permission === "denied" || state.permission === "unsupported";
  const label = state.enabled
    ? "Turn off browser notifications"
    : blocked ? "Browser notifications unavailable" : "Enable browser notifications";
  const buttonText = state.enabled ? "Notifications on" : blocked ? "Notifications unavailable" : "Notifications off";

  return (
    <div class="home-notification-control">
      <button
        type="button"
        class="btn btn-secondary"
        aria-label={label}
        disabled={blocked}
        onClick={() => {
          if (state.enabled) browserNotificationController.disable();
          else void browserNotificationController.enable();
        }}
      >
        {buttonText}
      </button>
      <span class="muted" role="status" aria-live="polite">{notificationStatusText(state)}</span>
    </div>
  );
}
