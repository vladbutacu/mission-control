import type { ConnectorConnection, ConnectorProviderStatus } from "../../../core/types.ts";
import { useState } from "preact/hooks";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList, FactRow } from "@ui/shared/components/edit-row.js";

export function authMethodLabel(method: ConnectorConnection["authMethod"]): string {
  if (method === "gh_cli") return "GitHub CLI session";
  return "Personal access token";
}

export function relativeTime(iso?: string): string {
  if (!iso) return "-";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "-";
  const diff = Date.now() - then;
  if (diff < 0) return "just now";
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

function TokenField({ provider, id, value, onInput }: { provider: ConnectorProviderStatus; id: string; value: string; onInput: (v: string) => void }) {
  return (
    <EditField
      label="Personal access token"
      htmlFor={id}
      hint={
        <>
          {provider.tokenHint}{" "}
          {provider.tokenHelpUrl ? (
            <a class="connector-help-link" href={provider.tokenHelpUrl} target="_blank" rel="noreferrer">
              Where do I get this?
            </a>
          ) : null}
        </>
      }
    >
      <input
        id={id}
        class="input connector-token-input"
        type="password"
        autocomplete="off"
        placeholder="Paste token here"
        value={value}
        onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
      />
    </EditField>
  );
}

/** Connected provider: one "Connection" row opens the sign-in dialog, where Disconnect lives (lower left). */
export function ConnectionSection({
  provider,
  connection,
  onConnectToken,
  onDisconnect
}: {
  provider: ConnectorProviderStatus;
  connection: ConnectorConnection;
  onConnectToken: (providerId: string, token: string) => Promise<void>;
  onDisconnect: (connectionId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isClickUp = provider.id === "clickup";
  const scopes = connection.scopes ?? [];

  function close(): void {
    setOpen(false);
    setToken("");
    setError(null);
  }

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditRowList title="Connection">
      <EditRow
        label="Connection"
        hint="Change how it signs in, or disconnect."
        value={authMethodLabel(connection.authMethod)}
        onOpen={() => setOpen(true)}
      />
      <FactRow label={isClickUp ? "Workspace" : "Account"} value={connection.accountLabel ?? "-"} mono={!isClickUp} />
      {isClickUp ? (
        <FactRow label="Lists synced" value={relativeTime(connection.config.clickup?.resourcesSyncedAt)} />
      ) : (
        <FactRow label="Token scopes" value={scopes.length ? scopes.join(" · ") : "-"} mono />
      )}
      <FactRow label="Connected" value={relativeTime(connection.connectedAt)} />

      <EditDialog
        open={open}
        title={`${provider.displayName} · Connection`}
        description={`Signed in as ${connection.accountLabel ?? "your account"} with a ${authMethodLabel(connection.authMethod).toLowerCase()}. Paste a new token to replace it.`}
        primaryLabel="Replace token"
        busy={busy}
        dirty={Boolean(token)}
        error={error}
        onClose={close}
        onSubmit={() => {
          const trimmed = token.trim();
          if (!trimmed) {
            setError("Paste a new token first, or press Cancel.");
            return;
          }
          return run(() => onConnectToken(provider.id, trimmed));
        }}
        destructive={{
          label: "Disconnect…",
          confirmText: `Disconnect ${provider.displayName}? Imported bindings stay, but live sync stops until you reconnect.`,
          confirmLabel: "Disconnect",
          onConfirm: () => run(() => onDisconnect(connection.id))
        }}
      >
        <EditGroup title="Sign-in">
          <TokenField provider={provider} id={`token-${provider.id}`} value={token} onInput={setToken} />
        </EditGroup>
      </EditDialog>
    </EditRowList>
  );
}

/** Not connected: the CLI session is the one primary action; a token row opens the token dialog. */
export function ConnectSection({
  provider,
  onConnectToken,
  onConnectGh
}: {
  provider: ConnectorProviderStatus;
  onConnectToken: (providerId: string, token: string) => Promise<void>;
  onConnectGh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const showGhCli = provider.id === "github" && provider.ghCliAvailable;

  async function connect(): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) {
      setError("Paste a token first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onConnectToken(provider.id, trimmed);
      setOpen(false);
      setToken("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <EditRowList
        title="Connect"
        description={`Once connected, ${provider.displayName} issues can be imported and bound to local repos under your projects directory.`}
      >
        {showGhCli ? (
          <div class="edit-row is-static connector-cli-row">
            <span class="edit-row-main">
              <span class="edit-row-label">GitHub CLI session</span>
              <span class="edit-row-hint">Uses the GitHub account already signed in on this computer.</span>
            </span>
            <button class="btn btn-primary" type="button" data-provider={provider.id} onClick={() => void onConnectGh()}>
              Use GitHub CLI session
            </button>
          </div>
        ) : null}
        <EditRow
          label="Personal access token"
          hint={provider.tokenHint}
          onOpen={() => {
            setError(null);
            setOpen(true);
          }}
        />
      </EditRowList>
      <EditDialog
        open={open}
        title={`Connect ${provider.displayName}`}
        description="Paste a personal access token. It is stored on this computer only."
        primaryLabel="Connect"
        busy={busy}
        dirty={Boolean(token)}
        error={error}
        onClose={() => {
          setOpen(false);
          setToken("");
        }}
        onSubmit={connect}
      >
        <EditGroup>
          <TokenField provider={provider} id={`connect-token-${provider.id}`} value={token} onInput={setToken} />
        </EditGroup>
      </EditDialog>
    </>
  );
}
