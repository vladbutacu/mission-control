import { useState } from "preact/hooks";
import type { GoogleAccount, GoogleProvider } from "../../../shared/google-connectors.ts";
import { EditRowList } from "@ui/shared/components/edit-row.js";
import { accountName } from "../connectors/account-picker.js";
import { useGoogleSettings } from "../connectors/google-detail.js";

type SourceLink = { href: string; label: string; hint?: string; status: string };
type Source = { label: string; setup: string; connections: SourceLink[] | undefined };

function sharing(account: GoogleAccount) {
  if (account.reconnect) return "Reconnect";
  if (!account.shared) return "Not shared";
  switch (account.monitoring?.state) {
    case "checking": return "Shared · Checking";
    case "delayed": return "Shared · Delayed";
    case "gap": return "Shared · Coverage gap";
    default: return "Shared";
  }
}

function googleSource(provider: GoogleProvider, label: string, accounts: GoogleAccount[] | undefined): Source {
  const setup = "#/settings?section=connectors&provider=" + provider;
  if (!accounts) return { label, setup, connections: undefined };
  const connected = accounts.filter(account => account.providerId === provider)
    .map(account => ({ ...account, accountLabel: account.email }));
  const connections = connected.map(account => {
    const names = account.shared && !account.reconnect ? account.calendars.map(calendar =>
      calendar.primary && calendar.label.toLowerCase() === account.email.toLowerCase()
        ? "Primary calendar" : calendar.label) : [];
    return {
      href: setup + "&account=" + encodeURIComponent(account.id),
      label: accountName(account, connected),
      hint: [label, ...names].join(" · "),
      status: sharing(account),
    };
  });
  return { label, setup, connections };
}

function SourceRow({ href, label, hint, status }: SourceLink) {
  return <a class="edit-row edit-row-btn" href={href}>
    <span class="edit-row-main">
      <span class="edit-row-label">{label}</span>
      {hint && <span class="edit-row-hint">{hint}</span>}
    </span>
    <span class="edit-row-value">{status}</span>
  </a>;
}

export function AssistantSources() {
  const { settings, error, refresh } = useGoogleSettings(true);
  const accounts = settings?.accounts;
  const catalog: Source[] = [
    googleSource("gmail", "Gmail", accounts),
    googleSource("google-calendar", "Google Calendar", accounts),
  ];
  const [adding, setAdding] = useState(false);
  const links = catalog.flatMap(source => source.connections ?? []);
  return <EditRowList title="Sources" actions={links.length > 0 &&
    <button class="btn" type="button" aria-expanded={adding}
      onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "Add source"}</button>}>
    {error ? <div class="edit-row is-static" role="alert">{error}
      <button class="btn" type="button" onClick={refresh}>Retry</button>
    </div> : null}
    {links.map(row => <SourceRow key={row.href} {...row} />)}
    {(adding || !links.length) && catalog.map(({ label, setup, connections }) =>
      <SourceRow key={setup} href={setup} label={label}
        status={!connections ? "Open settings" : connections.length ? "Manage accounts" : "Set up"} />)}
  </EditRowList>;
}
