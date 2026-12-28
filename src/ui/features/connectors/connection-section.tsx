import type { ConnectorConnection, ConnectorProviderStatus } from "../../../core/types.ts";
import type { ComponentChildren } from "preact";
import { previewGhSession, saveGhSession, type GhPreview, type GhSaveStatus } from "./gh-session.js";
import { useRef, useState } from "preact/hooks";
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
export function ConnectionSection({ children, sessionKey, ...props }: {
  sessionKey: string | undefined;
  children?: ComponentChildren;
} & SignInProps) {
  const { connection, provider } = props;
  const scopes = connection.scopes ?? [];
  return (
    <EditRowList title="Connection">
      <SignInRow key={sessionKey} {...props} />
      {children}
      {provider.id === "clickup" ? (
        <FactRow label="Lists synced" value={relativeTime(connection.config.clickup?.resourcesSyncedAt)} />
      ) : (
        <FactRow label="Token scopes" value={scopes.length ? scopes.join(" · ") : "-"} mono />
      )}
      {(connection.authMethod !== "gh_cli" || connection.identity) && <FactRow label="Connected" value={relativeTime(connection.connectedAt)} />}
    </EditRowList>
  );
}

interface SignInProps {
  provider: ConnectorProviderStatus;
  connection: ConnectorConnection;
  name: string;
  saveStatus: GhSaveStatus | undefined;
  onConnectToken: (providerId: string, token: string) => Promise<void>;
  onDisconnect: (connectionId: string) => Promise<void>;
}

function SignInRow({ provider, connection, name, saveStatus, onConnectToken, onDisconnect }: SignInProps) {
  const [mode, setMode] = useState<"token" | "cli" | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<GhPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const reloadRequired = saveStatus === "unknown" || saveStatus === "saved";
  const request = useRef(0);
  const cli = connection.authMethod === "gh_cli";
  const verify = cli && !connection.identity;

  function close(): void {
    request.current++;
    setMode(null);
    setPreview(null);
    setConfirmed(false);
    setToken("");
    setError(null);
  }

  async function openCli() {
    setMode("cli");
    if (!verify) return;
    const ticket = ++request.current;
    try {
      const account = await previewGhSession(connection.id);
      if (ticket !== request.current) return;
      setPreview(account);
    } catch (err) {
      if (ticket === request.current) setError((err as Error).message);
    }
  }

  const mismatch = preview && preview.login.toLowerCase() !== connection.accountLabel?.toLowerCase();

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      close();
    } catch (err) {
      if (mode === "cli" && verify) {
        setConfirmed(false);
        setPreview(null);
      }
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <EditRow
        label="Sign-in method"
        value={authMethodLabel(connection.authMethod)}
        hint={verify ? "Verify your original account before syncing issues." : null}
        hintId="connection-verification"
        disabled={!!saveStatus}
        onOpen={() => verify ? void openCli() : setMode("token")}
        aside={cli && <button class="btn" type="button" onClick={openCli} disabled={!!saveStatus}>
          {verify ? "Verify account" : "Refresh"}
        </button>}
      />
      {reloadRequired && <p role="alert">Reload Settings to check the current account.</p>}

      <EditDialog
        open={mode !== null}
        title={`${provider.displayName} · Connection`}
        description={verify ? `Confirm the original account for ${name} to resume syncing linked issues.`
          : mode === "cli" ? "Refresh the GitHub CLI session without changing projects or linked issues."
          : `Signed in as ${name} (${authMethodLabel(connection.authMethod)}). Paste a new token to replace it.`}
        primaryLabel={verify ? "Verify and save" : mode === "cli" ? "Refresh account" : "Replace token"}
        readOnly={mode === "cli" && (reloadRequired || (verify && (!preview || !!mismatch)))}
        busy={busy}
        dirty={Boolean(token)}
        error={mismatch ? "The login does not match. Run `gh auth switch` to select the original account, then reopen this dialog." : error}
        onClose={close}
        onSubmit={() => {
          if (mode === "cli") {
            if (verify && !confirmed) return setError("Confirm that this is the original account first.");
            const subject = connection.identity?.subject ?? preview?.subject;
            if (subject) return run(() => saveGhSession(connection, subject));
            return;
          }
          const trimmed = token.trim();
          if (!trimmed) {
            setError("Paste a new token first, or press Cancel.");
            return;
          }
          return run(() => onConnectToken(provider.id, trimmed));
        }}
        destructive={{
          label: "Disconnect…",
          confirmText: `Disconnect ${name} from ${provider.displayName}? Existing links will stop syncing. Reconnecting creates a new account connection.`,
          confirmLabel: "Disconnect",
          onConfirm: () => run(() => onDisconnect(connection.id))
        }}
      >
        <EditGroup title="Sign-in">
          {mode === "token" && <TokenField provider={provider} id={`token-${provider.id}`} value={token} onInput={setToken} />}
          {mode === "cli" && (connection.identity ? <FactRow label={name} value={`GitHub ID ${connection.identity.subject}`} />
            : preview ? <>
              <FactRow label={preview.login} value={`GitHub ID ${preview.subject}`} />
              {!mismatch && <label class="edit-field-label">
                <input type="checkbox" checked={confirmed} disabled={busy} onChange={event => {
                  setConfirmed(event.currentTarget.checked);
                  setError(null);
                }} /> This is the original account for my linked issues.
              </label>}
            </> : !error && <span role="status">Checking GitHub CLI…</span>)}
        </EditGroup>
      </EditDialog>
    </>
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
      <EditRowList title="Connect">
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
