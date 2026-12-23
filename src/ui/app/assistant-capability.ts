import { localDashboard } from "@ui/app/assistant-host.js";
import { readShell } from "@ui/data/route-state.js";
import { ui } from "./state.js";

const channel = "harness:assistant-changed";
let revision = 0;
let receiver: BroadcastChannel | undefined;

export function simulationActive() {
  return ui.simulationEnabled && new URLSearchParams(window.location.search).has("simulation");
}

export function assistantDashboardUrl() {
  if (localDashboard()) return;
  const url = new URL("/", window.location.origin);
  url.hostname = "127.0.0.1";
  url.hash = window.location.hash;
  return url.href;
}

export async function readDashboardShell(signal: AbortSignal) {
  const request = ++revision;
  const shell = await readShell(signal);
  signal.throwIfAborted();
  if (request === revision) {
    ui.simulationEnabled = shell.simulationEnabled;
    ui.viewerOrigin = shell.viewerOrigin;
    ui.assistantEnabled = shell.assistantEnabled;
  }
  return shell;
}

export function assistantChanged() {
  document.dispatchEvent(new Event(channel));
  receiver?.postMessage("refresh");
}

export function watchAssistant(render: () => void, failed: () => void) {
  function refresh() {
    void readDashboardShell(AbortSignal.timeout(15000)).then(render, failed);
  }
  document.addEventListener(channel, refresh);
  if (typeof BroadcastChannel !== "undefined") {
    receiver = new BroadcastChannel(channel);
    receiver.onmessage = event => {
      if (event.data === "refresh") document.dispatchEvent(new Event("harness:assistant-remote"));
    };
    document.addEventListener("harness:assistant-remote", refresh);
  }
}
