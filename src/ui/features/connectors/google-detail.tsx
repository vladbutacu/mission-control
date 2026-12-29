import { useCatalogState } from "@ui/shared/components/catalog-session.js";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ConnectorProviderStatus } from "../../../core/types.ts";
import type { GoogleAttempt, GoogleProvider, GoogleSettings } from "../../../shared/google-connectors.ts";
import { api } from "@ui/data/api.js";
import { AccountPicker } from "./account-picker.js";
import { IdentityHeader } from "./connector-view-components.js";
import { GoogleAccess } from "./google-access.js";

const base = "/api/connectors/google";

export function isGoogle(id: string): id is GoogleProvider {
  return id === "gmail" || id === "google-calendar";
}

export function useGoogleSettings(enabled: boolean) {
  const [settings, setSettings] = useState<GoogleSettings | null>(null);
  const [error, setError] = useState("");
  const generation = useRef(0);

  async function refresh() {
    const current = ++generation.current;
    setError("");
    try {
      const result = await api<GoogleSettings>(base);
      if (!result) throw new Error("Missing Google settings.");
      if (current === generation.current) setSettings(result);
    } catch {
      if (current !== generation.current) return;
      setSettings(null);
      setError("Could not load Google accounts.");
    }
  }

  useEffect(() => {
    if (enabled) void refresh();
    return () => { generation.current++; };
  }, [enabled]);
  return { settings, error, refresh };
}

type Attempt = { id: string; url: string };

function GoogleSignIn({ provider, configured, canReplaceClient, onConnected, refresh }: {
  provider: ConnectorProviderStatus;
  configured: boolean;
  canReplaceClient?: boolean;
  onConnected: (id: string) => void;
  refresh: () => Promise<void>;
}) {
  const [attempt, setAttempt] = useState<(Attempt & { blocked: boolean }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancelling = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const opening = useRef<Window | null | undefined>(undefined);
  const path = attempt && `${base}/pending/${encodeURIComponent(attempt.id)}`;

  useLayoutEffect(() => () => {
    opening.current?.close();
    opening.current = undefined;
  }, []);

  useEffect(() => {
    if (!path) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(url: string) {
      try {
        const result = await api<GoogleAttempt>(url);
        if (stopped) return;
        if (result?.status === "pending") {
          timer = setTimeout(() => void poll(url), 1500);
          return;
        }
        stopped = true;
        setAttempt(null);
        if (result?.status === "connected" && result.accountId) onConnected(result.accountId);
        else setError("Google sign-in did not finish. Try again.");
        await refresh();
      } catch {
        if (!stopped) setError("Could not check sign-in. Cancel and try again.");
      }
    }
    timer = setTimeout(() => void poll(path), 1500);
    return () => {
      clearTimeout(timer);
      if (stopped) return;
      stopped = true;
      if (!cancelling.current) void api(path, { method: "DELETE" }).catch(() => undefined).then(refresh);
    };
  }, [path]);

  async function run(action: () => Promise<void>, message: string) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  async function configure(file: File) {
    const { installed: { client_id, client_secret } } = JSON.parse(await file.text());
    if (typeof client_id !== "string" || typeof client_secret !== "string") throw new Error();
    await api(`${base}/client`, { method: "POST", body: JSON.stringify({ installed: { client_id, client_secret }, ...(canReplaceClient && { replace: true }) }) });
    await refresh();
  }

  async function connect() {
    const tab = window.open("about:blank", "_blank");
    opening.current = tab;
    try {
      if (tab) tab.opener = null;
      const result = await api<Attempt>(`${base}/${provider.id}/connect`, { method: "POST", body: "{}" });
      if (!result?.id || typeof result.id !== "string" ||
          !result.url.startsWith("https://accounts.google.com/o/oauth2/v2/auth?")) throw new Error();
      if (opening.current !== tab) {
        await api(`${base}/pending/${encodeURIComponent(result.id)}`, { method: "DELETE" });
        return;
      }
      const blocked = !tab || tab.closed || tab.opener !== null;
      if (blocked) tab?.close();
      else tab.location.replace(result.url);
      cancelling.current = false;
      setAttempt({ ...result, blocked });
    } catch (error) {
      tab?.close();
      throw error;
    } finally {
      opening.current = undefined;
    }
  }

  return (
    <section class="connector-connect">
      {(!configured || (canReplaceClient && !attempt)) && (
        <div class="connector-connect-field">
          {!configured && <p class="connector-connect-hint">Import a desktop client to enable Google sign-in.</p>}
          <details>
            <summary>Advanced setup</summary>
            <p class="connector-connect-hint">Import a Google Desktop OAuth client for both connectors.</p>
            <input ref={fileInput} hidden aria-label="Google Desktop OAuth client JSON"
              type="file" accept=".json,application/json" disabled={busy}
              onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void run(() => configure(file), "Could not import the desktop client. Check the JSON file.");
              }} />
            <button type="button" class="btn btn-primary" disabled={busy} onClick={() => fileInput.current?.click()}>
              {busy ? "Importing…" : canReplaceClient ? "Replace client JSON" : "Import client JSON"}
            </button>
          </details>
        </div>
      )}
      {configured && (attempt && path ? (
        <div class="connector-account-picker">
          {attempt.blocked
            ? <a class="btn btn-primary" href={attempt.url} target="_blank" rel="noopener noreferrer">Continue with Google</a>
            : <span role="status">Waiting for Google sign-in…</span>}
          <button type="button" class="btn" disabled={busy} onClick={() => void run(async () => {
            await api(path, { method: "DELETE" });
            cancelling.current = true;
            setAttempt(null);
            await refresh();
          }, "Could not cancel sign-in.")}>Cancel</button>
        </div>
      ) : (
        <div class="connector-connect-field">
          <p class="connector-connect-hint">{provider.tokenHint}</p>
          <button type="button" class="google-sign-in" disabled={busy}
            onClick={() => void run(connect, "Could not start Google sign-in.")}>
            <img src="/google-signin.png" alt="Sign in with Google" width={180} height={40} />
          </button>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function GoogleDetail({ provider, google, linked }: {
  provider: ConnectorProviderStatus;
  google: ReturnType<typeof useGoogleSettings>;
  linked: string | null;
}) {
  const { settings, error, refresh } = google;
  const [choice, choose] = useCatalogState<string | null | undefined>(`google.${provider.id}`, undefined, !!linked);
  const accounts = settings?.accounts.filter(row => row.providerId === provider.id) ?? [];
  const requested = choice === undefined ? linked : choice;
  const account = requested === null && choice === undefined && accounts.length === 1
    ? accounts[0] : accounts.find(row => row.id === requested);
  return (
    <div class="catalog-detail-inner">
      <IdentityHeader provider={provider} choosing={!settings || (!!accounts.length && !account)}
        {...(account ? { connection: account.reconnect ? { status: "error", lastError: "Reconnect this account." } : { status: "connected" } } : {})} />
      {error ? <div role="alert">{error} <button type="button" class="btn" onClick={refresh}>Retry</button></div>
        : !settings ? <span role="status">Loading accounts…</span> : (
          <>
            {!!accounts.length && <AccountPicker accounts={accounts.map(row => ({ id: row.id, accountLabel: row.email }))}
              selected={choice === null ? null : account?.id ?? ""} onSelect={choose} />}
            {linked && choice === undefined && !account && <p role="status">This account is no longer connected.</p>}
            {account && <GoogleAccess key={account.id} account={account} sam={settings.sam} refresh={refresh}
              initiallyOpen={account.id === linked && choice === undefined && !account.reconnect} />}
            {(!accounts.length || choice === null || account?.reconnect) &&
              <GoogleSignIn provider={provider} configured={settings.configured} canReplaceClient={!!settings.canReplaceClient}
                onConnected={choose} refresh={refresh} />}
          </>
        )}
    </div>
  );
}
