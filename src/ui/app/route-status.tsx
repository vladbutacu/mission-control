import { render } from "preact";
import { ViewShell } from "@ui/shared/components/view-shell.js";
import { $ } from "@ui/shell/dom.js";
import { assistantDashboardUrl } from "./assistant-capability.js";
import { navigate } from "./router.js";
import { ui } from "./state.js";

export function showDestination() {
  const root = $("#viewContent");
  if (!root) return;
  const label = ui.view[0]?.toUpperCase() + ui.view.slice(1);
  const title = ui.view === "project" ? ui.data?.projects?.find(project => project.id === ui.taskId)?.name
    : ui.view === "task" ? ui.data?.tasks.find(task => task.id === ui.taskId)?.title
    : ui.view === "home" ? "Needs you" : label;
  render(<ViewShell title={title ?? label}>
    <div aria-busy="true" role="status" aria-label={`Preparing ${label}`} />
  </ViewShell>, root);
}

export function showRouteStatus(status: "unavailable" | "failed", retry?: () => void, message?: string): void {
  const root = $("#viewContent");
  if (!root) return;
  const label = ui.view[0]?.toUpperCase() + ui.view.slice(1);
  const local = status === "unavailable" && assistantDashboardUrl();
  render(
    <div class="view" role="status" id="routeStatus">
      <h1 class="view-title">{label}</h1>
      {local && <a class="btn" href={local}>Open Assistant at 127.0.0.1</a>}
      {status === "unavailable" && !local && <>
        <p>Assistant isn’t configured.</p>
        <button class="btn" onClick={() => navigate("settings", null, { settingsSection: "assistant" })}>Set up Assistant</button>
      </>}
      {status === "failed" && <>
        <p>{message ?? "Couldn’t load this page."}</p>
        <button class="btn" onClick={retry}>Retry</button>
      </>}
    </div>, root
  );
}
