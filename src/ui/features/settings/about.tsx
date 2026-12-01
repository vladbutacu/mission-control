import { useEffect, useRef, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { confirm } from "@ui/overlays/confirm.js";
import { checkForUpdates, type VersionStatus } from "@ui/shell/update-pill.js";

export function AboutSettings({ root }: { root: string }) {
  const [version, setVersion] = useState<VersionStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [versionError, setVersionError] = useState("");
  const [shutdownState, setShutdownState] = useState<"idle" | "confirming" | "stopping">("idle");
  const [shutdownError, setShutdownError] = useState("");
  const manuallyChecked = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<VersionStatus>("/api/version", { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted && !manuallyChecked.current) setVersion(value);
    }).catch(() => {
      if (!controller.signal.aborted && !manuallyChecked.current) {
        setVersionError("Could not load version status.");
      }
    });
    return () => controller.abort();
  }, []);

  async function check(): Promise<void> {
    manuallyChecked.current = true;
    setChecking(true);
    setVersionError("");
    try {
      setVersion(await checkForUpdates());
    } catch (error) {
      setVersionError((error as Error).message);
    } finally {
      setChecking(false);
    }
  }

  async function shutdown(): Promise<void> {
    setShutdownError("");
    setShutdownState("confirming");
    const approved = await confirm({
      title: "Shut down Mission Control?",
      message: "This stops running agents and takes the web app offline. Start it again from your terminal with mission-control.",
      confirmLabel: "Shut down",
      tone: "danger"
    });
    if (!approved) {
      setShutdownState("idle");
      return;
    }
    setShutdownState("stopping");
    try {
      await api("/api/shutdown", { method: "POST", body: JSON.stringify({ confirmed: true }) });
    } catch (error) {
      setShutdownError((error as Error).message);
      setShutdownState("idle");
    }
  }

  const versionMessage = checking ? "Checking npm…" : versionError || (
    version?.behind ? "An update is available." :
    version?.latest ? "Up to date with the published release." : "Use Check for updates to look up the latest release."
  );

  return (
    <div class="settings-facts">
      <div>
        <div class="settings-fact-k">Version</div>
        <div class="settings-fact-v settings-fact-mono">
          {version?.installed ?? "—"}
          {version?.latest ? ` (latest: ${version.latest})` : ""}
        </div>
        <div class="settings-fact-desc" role="status">{versionMessage}</div>
        <div class="settings-fact-desc">
          <button type="button" class="btn btn-sm" disabled={checking} onClick={() => void check()}>
            Check for updates
          </button>
        </div>
      </div>
      <div class="settings-fact-wide">
        <div class="settings-fact-k">Mission Control root</div>
        <div class="settings-fact-v settings-fact-mono">{root}</div>
        <div class="settings-fact-desc">Active repository the server is watching.</div>
      </div>
      <div>
        <div class="settings-fact-k">Settings file</div>
        <div class="settings-fact-v settings-fact-mono">data/state/settings.json</div>
        <div class="settings-fact-desc">On-disk location for persisted preferences.</div>
      </div>
      <div class="settings-fact-wide">
        <div class="settings-fact-k">Server</div>
        <button type="button" class="btn btn-sm btn-danger" disabled={shutdownState !== "idle"}
          onClick={() => void shutdown()}>
          Shut down Mission Control
        </button>
        <div class="settings-fact-desc" role="status">
          {shutdownError || (shutdownState === "stopping" ? "Shutting down. To reopen the app, run mission-control in your terminal." : "")}
        </div>
      </div>
    </div>
  );
}
