import { useEffect, useState } from "preact/hooks";
import { apiWithHeaders } from "@ui/data/api.js";
import { confirm } from "@ui/overlays/confirm.js";
import { isNewerAgentKitVersion } from "../../../core/plugins/version.js";
import { settingsHref } from "./sections.js";

export interface AgentKitPluginState {
  mode: "managed" | "shared" | "disconnected";
  installedVersion: string | null;
  sharedVersion: string | null;
  release?: { version: string; digest: string };
  affectedWorkflows: Array<{ id: string; name: string }>;
  unavailableWorkflows?: Array<{ id: string; name: string }>;
  cleanupPending?: boolean;
  fingerprint: string;
}

type AgentKitAction = "install" | "update" | "connect" | "uninstall" | "disconnect" | "cleanup";
type BusyAction = "load" | "check" | AgentKitAction | null;

export function pluginRemovalMessage(state: AgentKitPluginState): string {
  const workflows = state.affectedWorkflows.map((workflow) => workflow.name);
  if (!workflows.length) {
    return "No dependent workflows are currently known.";
  }
  return "These workflows will lose a required AgentKit skill:";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "AgentKit request failed.";
}

function sourceLabel(state: AgentKitPluginState): string {
  if (state.mode === "managed") return "Managed by Mission Control";
  if (state.mode === "shared" && state.installedVersion) return "Connected to shared AgentKit";
  if (state.mode === "shared") return "Shared AgentKit unavailable";
  return "Not connected";
}

function Fact({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <dt class="settings-fact-k">{label}</dt>
      <dd class="settings-fact-v">{value}</dd>
      {note ? <p class="settings-fact-desc">{note}</p> : null}
    </div>
  );
}

export function PluginsPanel() {
  const [state, setState] = useState<AgentKitPluginState | null>(null);
  const [busy, setBusy] = useState<BusyAction>("load");
  const [error, setError] = useState<string | null>(null);

  async function getState(path = "/api/plugins/agentkit", options?: RequestInit): Promise<AgentKitPluginState> {
    const result = await apiWithHeaders<AgentKitPluginState>(path, options);
    if (!result.data) throw new Error("The plugin service returned no state.");
    return result.data;
  }

  async function load(): Promise<void> {
    setBusy("load");
    try {
      setState(await getState());
      setError(null);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function checkForUpdates(): Promise<void> {
    setBusy("check");
    try {
      setState(await getState("/api/plugins/agentkit/check", { method: "POST", body: "{}" }));
      setError(null);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  }

  async function apply(action: AgentKitAction): Promise<void> {
    if (!state) return;
    const release = state.release;
    if ((action === "install" || action === "update") && !release) return;
    setBusy(action);
    const body = {
      action,
      fingerprint: state.fingerprint,
      ...(action === "install" || action === "update" ? { version: release!.version, digest: release!.digest } : {})
    };
    try {
      const updated = await getState("/api/plugins/agentkit/apply", { method: "POST", body: JSON.stringify(body) });
      setState(updated.release || !release ? updated : { ...updated, release });
      setError(null);
    } catch (failure) {
      const message = errorMessage(failure);
      setState((current) => {
        if (!current) return current;
        const refreshed = { ...current };
        delete refreshed.release;
        return refreshed;
      });
      try {
        setState(await getState());
      } catch {
        // Keep the failed release choice cleared if the status refresh also fails.
      }
      setError(message);
    } finally {
      setBusy(null);
    }
  }

  async function remove(): Promise<void> {
    if (!state) return;
    const shared = state.mode === "shared";
    const action = shared ? "disconnect" : "uninstall";
    const accepted = await confirm({
      title: shared ? "Disconnect shared AgentKit?" : "Uninstall AgentKit from Mission Control?",
      message: `${shared ? "Mission Control will stop using the shared AgentKit installation." : "This removes only Mission Control's managed AgentKit installation."} ${pluginRemovalMessage(state)}`,
      ...(state.affectedWorkflows.length ? { listItems: state.affectedWorkflows.map((workflow) => workflow.name) } : {}),
      confirmLabel: shared ? "Disconnect" : "Uninstall",
      tone: "danger"
    });
    if (accepted) await apply(action);
  }

  const release = state?.release;
  const currentVersion = state?.mode === "shared" ? state.sharedVersion : state?.installedVersion;
  const updateAvailable = Boolean(release && currentVersion && isNewerAgentKitVersion(release.version, currentVersion));
  const sharedConnected = state?.mode === "shared" && Boolean(state.installedVersion);
  const canInstall = Boolean(release && state && (state.mode === "disconnected" || (state.mode === "shared" && !state.installedVersion)));
  const cleanupPending = Boolean(state?.cleanupPending);
  const isBusy = busy !== null;

  return (
    <section class="settings-plugin-panel" aria-labelledby="settings-plugin-title">
      <header class="settings-plugin-heading">
        <div>
          <h1 class="settings-block-title" id="settings-plugin-title">Plugins</h1>
        </div>
        <a class="btn btn-sm" href={settingsHref("skills")}>Skills</a>
      </header>

      {error ? <p class="settings-plugin-error" role="alert">{error}</p> : null}
      {!state ? (
        <div class="card">
          <p class="settings-muted" role={error ? undefined : "status"}>{error ? "Plugin status is unavailable." : "Loading AgentKit status…"}</p>
          {error ? <button class="btn btn-sm" type="button" disabled={isBusy} onClick={() => void load()}>Retry</button> : null}
        </div>
      ) : (
        <article class="card settings-plugin-card">
          <header class="settings-plugin-card-head">
            <div>
              <p class="card-title">AgentKit</p>
              <h2 class="settings-plugin-source">{sourceLabel(state)}</h2>
            </div>
            <button class="btn btn-sm" type="button" disabled={isBusy || cleanupPending} onClick={() => void checkForUpdates()}>
              {busy === "check" ? "Checking…" : "Check for updates"}
            </button>
          </header>

          <dl class="settings-facts">
            <Fact label="Installed version" value={state.installedVersion ?? "Not installed"} />
            <Fact label="Available version" value={release?.version ?? "Not checked"} />
            <Fact label="Shared version" value={state.sharedVersion ?? "Unavailable"} />
          </dl>

          {state.mode === "shared" && updateAvailable ? (
            <p class="settings-plugin-note">Updating creates a copy for Mission Control. The shared installation stays unchanged.</p>
          ) : state.mode === "disconnected" && !release && !state.sharedVersion ? (
            <p class="settings-plugin-note">Check for a release to install AgentKit.</p>
          ) : null}

          {state.installedVersion && state.unavailableWorkflows?.length ? (
            <details class="settings-advanced settings-plugin-warning">
              <summary>{state.unavailableWorkflows.length} workflow{state.unavailableWorkflows.length === 1 ? " has" : "s have"} unavailable AgentKit skill files</summary>
              <p>These workflows require AgentKit skill files that are not currently available:</p>
              <ul>{state.unavailableWorkflows.map((workflow) => <li key={workflow.id}>{workflow.name}</li>)}</ul>
            </details>
          ) : null}

          <div class="settings-plugin-actions">
            {!cleanupPending && canInstall ? (
              <button class="btn btn-primary" type="button" disabled={isBusy} onClick={() => void apply("install")}>
                {busy === "install" ? "Installing…" : "Install"}
              </button>
            ) : null}
            {!cleanupPending && state.mode !== "disconnected" && updateAvailable ? (
              <button class="btn btn-primary" type="button" disabled={isBusy} onClick={() => void apply("update")}>
                {busy === "update" ? "Updating…" : "Update"}
              </button>
            ) : null}
            {!cleanupPending && state.mode === "managed" && state.installedVersion && release?.version === state.installedVersion ? (
              <span class="settings-chip is-ok">Up to date</span>
            ) : null}
            {!cleanupPending && state.mode === "disconnected" && state.sharedVersion ? (
              <button class="btn" type="button" disabled={isBusy} onClick={() => void apply("connect")}>
                {busy === "connect" ? "Connecting…" : "Connect shared"}
              </button>
            ) : null}
            {cleanupPending ? (
              <button class="btn btn-sm" type="button" disabled={isBusy} onClick={() => void apply("cleanup")}>
                {busy === "cleanup" ? "Cleaning up…" : "Retry cleanup"}
              </button>
            ) : null}
            {!cleanupPending && (state.mode === "managed" || sharedConnected) ? (
              <details class="settings-advanced settings-plugin-menu">
                <summary>More actions</summary>
                <button class="btn btn-danger btn-sm" type="button" disabled={isBusy} onClick={() => void remove()}>
                  {state.mode === "shared" ? "Disconnect" : "Uninstall from Mission Control"}
                </button>
              </details>
            ) : null}
          </div>
        </article>
      )}
    </section>
  );
}
