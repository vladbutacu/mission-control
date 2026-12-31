import { useEffect, useRef, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { confirm } from "@ui/overlays/confirm.js";
import { checkForUpdates, openUpdateModal, refreshUpdateStatus, subscribeUpdateStatus, type VersionStatus } from "@ui/shell/update-pill.js";
import { copyUpdateDiagnostics, updateProgress } from "@ui/shell/update-progress.js";

export function AboutSettings({ root }: { root: string }) {
  const [version, setVersion] = useState<VersionStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [versionError, setVersionError] = useState("");
  const [shutdownState, setShutdownState] = useState<"idle" | "confirming" | "stopping">("idle");
  const [shutdownError, setShutdownError] = useState("");
  const manuallyChecked = useRef(false);

  const [copyMessage, setCopyMessage] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const unsubscribe = subscribeUpdateStatus((value) => {
      if (!controller.signal.aborted) {
        setVersion(value);
        setVersionError("");
      }
    });
    void refreshUpdateStatus(controller.signal).then((value) => {
      if (!value && !controller.signal.aborted && !manuallyChecked.current) {
        setVersionError("Could not load version status.");
      }
    });
    return () => { controller.abort(); unsubscribe(); };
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
      message: "This stops running agents and takes Mission Control offline.",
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

  const progress = version?.attempt ? updateProgress(version.attempt, Date.now(), root) : null;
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
        {version?.recoveryDiagnostic && <div class="settings-fact-desc" role="status">
          {version.recoveryDiagnostic === "retired_cleanup_failed"
            ? "The update is running. The previous installation could not be removed. Check its permissions before updating again."
            : "Update recovery is pending. Resolve it before updating again."}
        </div>}
        {progress && <div class="settings-fact-desc" role="status">
          <div>{progress.label}</div>
          <div>{progress.timing}</div>
          {progress.failed && progress.log && <div>Log: {progress.log}</div>}
        </div>}
        {progress?.failed && <div class="settings-fact-desc">
          <button type="button" class="btn btn-sm" onClick={() => {
            void copyUpdateDiagnostics(progress.details).then(() => setCopyMessage("Diagnostics copied."))
              .catch(() => setCopyMessage(`Copy these diagnostics manually. ${progress.details}`));
          }}>Copy diagnostics</button>
          <span role="status">{copyMessage}</span>
        </div>}
        {version && (version.behind || progress) && <div class="settings-fact-desc">
          <button type="button" class="btn btn-sm" onClick={() => openUpdateModal(version, root)}>Update details</button>
        </div>}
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
          {shutdownError || (shutdownState === "stopping" ? "Shutting down Mission Control…" : "")}
        </div>
      </div>
    </div>
  );
}
