import { useState } from "preact/hooks";
import type { ConnectorConnection, ProjectSelection } from "../../../core/types.ts";
import type { ProjectSummary } from "@ui/app/types.js";
import { EditDialog, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRow } from "@ui/shared/components/edit-row.js";

type AccountOption = Pick<ConnectorConnection, "id" | "accountLabel" | "identity">;

export function accountName(connection: AccountOption, accounts: AccountOption[]) {
  const name = connection.accountLabel || "Account";
  const matches = accounts.filter(row => (row.accountLabel || "Account") === name);
  if (matches.length < 2) return name;
  const subject = connection.identity?.subject;
  const unique = subject && matches.every(row => row.id === connection.id || row.identity?.subject !== subject);
  return `${name} · ${unique ? subject : connection.id}`;
}

export function AccountPicker({ accounts, selected, onSelect }: {
  accounts: AccountOption[];
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  return (
    <div class="connector-account-picker">
      <select
        aria-label="Account"
        class="select"
        value={selected ?? ""}
        onChange={(event) => onSelect(event.currentTarget.value)}
      >
        <option value="" disabled>{selected === null ? "New account" : "Choose account"}</option>
        {accounts.map(account => (
          <option key={account.id} value={account.id}>{accountName(account, accounts)}</option>
        ))}
      </select>
      {selected !== null ? (
        <button type="button" class="btn" onClick={() => onSelect(null)}>New account</button>
      ) : null}
    </div>
  );
}

export function ProjectAssignments({ connection, accounts, projects, onSave }: {
  connection: ConnectorConnection;
  accounts: ConnectorConnection[];
  projects: ProjectSummary[];
  onSave: (id: string, projectIds: string[], expectedProjectIds: ProjectSelection) => Promise<void>;
}) {
  const stored = connection.config.projectIds ?? null;
  const automatic = stored === null && connection.defaultProjectAccess === true;
  const saved = stored?.filter(id => projects.some(project => project.id === id)) ?? (automatic ? projects.filter(p => p.status !== "paused").map(p => p.id) : []);
  const [draft, setDraft] = useState<{
    ids: string[];
    expected: string[] | null;
    automatic: boolean;
  } | null>(null);
  const stale = draft !== null && (automatic !== draft.automatic ||
    JSON.stringify(stored) !== JSON.stringify(draft.expected));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = draft?.ids ?? saved;
  const dirty = ids.length !== saved.length || ids.some(id => !saved.includes(id));
  const names = saved.map(id => projects.find(project => project.id === id)?.name ?? id);
  const available = projects.filter(project => project.status !== "paused" || saved.includes(project.id));

  async function save() {
    if (!draft || stale) return;
    if (!dirty) {
      setDraft(null);
      return;
    }
    setBusy(true);
    try {
      await onSave(connection.id, ids, draft.automatic ? "automatic" : draft.expected);
      setDraft(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <EditRow label="Projects" value={automatic ? "All projects" : names.length > 1 ? `${names.length} projects` : names[0] ?? "None"}
        disabled={!available.length} onOpen={() => {
          setError(null);
          setDraft({ ids: saved, expected: stored, automatic });
        }} />
      <EditDialog open={draft !== null} title={`Projects · ${accountName(connection, accounts)}`}
        busy={busy} dirty={dirty} readOnly={stale}
        error={stale ? "Projects changed. Close and reopen Projects to review the latest selection." : error} onClose={() => setDraft(null)} onSubmit={save}>
        <EditGroup title="Use this account for merge requests">
          <div class="connector-project-choices">
            {available.map(project => {
              const owner = accounts.find(row => row.id !== connection.id && row.config.projectIds?.includes(project.id));
              const checked = ids.includes(project.id);
              return (
                <label class="connector-project-choice" key={project.id}>
                  <input type="checkbox" checked={checked} disabled={stale || !!owner || (project.status === "paused" && !checked)}
                    onChange={() => draft && setDraft({
                      ...draft, ids: checked ? ids.filter(id => id !== project.id) : [...ids, project.id]
                    })} />
                  <span>{project.name}</span>
                  {owner ? <span class="edit-row-hint">{accountName(owner, accounts)}</span> : null}
                </label>
              );
            })}
          </div>
        </EditGroup>
      </EditDialog>
    </>
  );
}
