import { viewerOrigin } from "../../assistant/service/viewer-origin.ts";
import type { StateDomain } from "../../shared/state-scopes.ts";
import type { UIState } from "@ui/app/state.js";
import type { AppState, ProjectSummary } from "@ui/app/types.js";
import { apiWithHeaders } from "./api.js";

interface Shell {
  projects: ProjectSummary[];
  theme: UIState["theme"];
}

export async function readShell(signal: AbortSignal) {
  const { data, headers } = await apiWithHeaders<Shell>("/api/state/shell", { signal, cache: "no-store" });
  signal.throwIfAborted();
  if (!Array.isArray(data?.projects) || (data.theme !== "dark" && data.theme !== "light")) {
    throw new Error("Invalid dashboard shell");
  }
  const simulationEnabled = headers.get("X-Sam-Simulation") === "1";
  const origin = window.location.hostname === "127.0.0.1" ? viewerOrigin(headers.get("X-Sam-Viewer-Origin")) : null;
  return { ...data, simulationEnabled, viewerOrigin: origin, assistantEnabled: simulationEnabled || !!origin };
}

export function initialState(projects: ProjectSummary[]): AppState {
  return {
    projects, root: "", tasks: [], runs: [], memoryPages: [], autonomyJobs: [],
    connectors: { providers: [], connections: [] }
  };
}

export function routeDomains({ view, projectTab, settingsSection }: UIState): StateDomain[] {
  switch (view) {
    case "home":
    case "tasks": return ["tasks"];
    case "task": return ["tasks", "runs", "settings"];
    case "project":
      if (projectTab === "memory") return ["tasks", "memory"];
      if (projectTab === "runs") return ["tasks", "runs"];
      if (projectTab === "autonomy") return ["tasks", "autonomy", "settings"];
      return ["tasks"];
    case "settings":
      switch (settingsSection) {
        case "agents":
        case "monitoring": return ["settings", "autonomy"];
        case "tools":
        case "workflows": return ["settings"];
        case "connectors": return ["connectors", "autonomy"];
        case "maintenance": return ["settings", "runs", "connectors"];
        default: return [];
      }
    default: return [];
  }
}
