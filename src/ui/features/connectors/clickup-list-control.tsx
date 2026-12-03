import type { ConnectorConnection, ConnectorResourceOption } from "../../../core/types.ts";
import type { ProjectSummary } from "@ui/app/types.js";
import { useMemo, useState } from "preact/hooks";
import { errorToast } from "@ui/overlays/toast.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowSwitch } from "@ui/shared/components/edit-row.js";

export interface ClickUpListControlProps {
  connection: ConnectorConnection;
  resources: ConnectorResourceOption[];
  projects: ProjectSummary[];
  onChange: (
    connectionId: string,
    listIds: string[],
    resources: ConnectorResourceOption[],
    projectBindings: Record<string, string>
  ) => Promise<void>;
}

interface ListRow {
  id: string;
  name: string;
  context: string;
}

/** Split a "team / space / folder / list" label into a list name + its context path. */
function splitLabel(label: string): { name: string; context: string } {
  const parts = label.split(" / ").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return { name: label, context: "" };
  const name = parts[parts.length - 1] ?? label;
  const context = parts.slice(0, -1).join(" / ");
  return { name, context };
}

/**
 * One row per ClickUp list (subscribedListIds + listProjectBindings). The switch
 * subscribes on the spot; the row opens a dialog to subscribe and bind a project together.
 */
export function ClickUpListControl({ connection, resources, projects, onChange }: ClickUpListControlProps) {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<ListRow | null>(null);
  const [draftOn, setDraftOn] = useState(false);
  const [draftProject, setDraftProject] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = new Set([
    ...(connection.config.clickup?.subscribedListIds ?? []),
    ...(connection.config.clickup?.listId ? [connection.config.clickup.listId] : [])
  ]);
  const bindings = connection.config.clickup?.listProjectBindings ?? {};
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

  const rows = useMemo<ListRow[]>(
    () => resources.map((resource) => ({ id: resource.id, ...splitLabel(resource.label) })),
    [resources]
  );
  const q = query.trim().toLowerCase();
  const filtered = q ? rows.filter((row) => `${row.context} ${row.name}`.toLowerCase().includes(q)) : rows;
  const subscribedCount = rows.filter((row) => selected.has(row.id)).length;

  function emit(nextSelected: Set<string>, nextBindings: Record<string, string>): Promise<void> {
    const nextIds = resources.map((entry) => entry.id).filter((id) => nextSelected.has(id));
    const nextResources = resources.filter((entry) => nextSelected.has(entry.id));
    const prunedBindings = Object.fromEntries(
      Object.entries(nextBindings).filter(([listId, projectId]) => nextSelected.has(listId) && projectId)
    );
    return onChange(connection.id, nextIds, nextResources, prunedBindings);
  }

  function toggle(id: string, checked: boolean): void {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    emit(next, bindings).catch((err: unknown) => errorToast((err as Error).message));
  }

  function open(row: ListRow): void {
    setEditing(row);
    setDraftOn(selected.has(row.id));
    setDraftProject(bindings[row.id] ?? "");
    setError(null);
  }

  async function save(): Promise<void> {
    if (!editing) return;
    const next = new Set(selected);
    if (draftOn) next.add(editing.id);
    else next.delete(editing.id);
    setBusy(true);
    try {
      await emit(next, { ...bindings, [editing.id]: draftProject });
      setEditing(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (resources.length === 0) {
    return (
      <div class="edit-row is-static connector-map-empty">
        <span class="edit-row-main">
          <span class="edit-row-label">No ClickUp lists synced yet.</span>
          <span class="edit-row-hint">Use “Sync lists” to pull your workspace lists, then subscribe the ones to poll.</span>
        </span>
      </div>
    );
  }

  const dirty = editing ? draftOn !== selected.has(editing.id) || draftProject !== (bindings[editing.id] ?? "") : false;

  return (
    <>
      <div class="connector-lists-toolbar">
        <span class="connector-map-count">
          <b>{subscribedCount}</b> of {rows.length} {rows.length === 1 ? "list" : "lists"} polled
        </span>
        {rows.length > 6 ? (
          <input
            class="input connector-lists-filter"
            type="text"
            placeholder="Filter lists…"
            aria-label="Filter ClickUp lists"
            autocomplete="off"
            value={query}
            onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
          />
        ) : null}
      </div>
      <div class="edit-row-list" data-provider="clickup" data-connection-id={connection.id}>
        {filtered.map((row) => {
          const on = selected.has(row.id);
          const bound = bindings[row.id];
          return (
            <EditRow
              key={row.id}
              label={row.name}
              hint={row.context || undefined}
              value={on ? (bound ? projectName(bound) : "No project") : "Not polled"}
              onOpen={() => open(row)}
              aside={<EditRowSwitch label={`Poll ${row.name}`} checked={on} onChange={(v) => toggle(row.id, v)} />}
            />
          );
        })}
        {filtered.length === 0 ? (
          <div class="edit-row is-static">
            <span class="edit-row-hint">No lists match “{query}”.</span>
          </div>
        ) : null}
      </div>
      <p class="edit-row-section-desc connector-lists-foot">
        Polled lists are checked for tasks and comments containing <code>@omc</code>. The bound project receives
        imported tasks.
      </p>

      <EditDialog
        open={editing !== null}
        title={editing ? `ClickUp list · ${editing.name}` : "ClickUp list"}
        description={editing?.context ? `In ${editing.context}.` : undefined}
        busy={busy}
        dirty={dirty}
        error={error}
        onClose={() => setEditing(null)}
        onSubmit={save}
      >
        <EditGroup title="Polling">
          <label class="connector-list-poll">
            <input type="checkbox" checked={draftOn} onChange={(e) => setDraftOn((e.currentTarget as HTMLInputElement).checked)} />
            <span>Poll this list for tasks and @omc comments</span>
          </label>
        </EditGroup>
        <EditGroup title="Project">
          <EditField label="Project for imported tasks" htmlFor="clickup-list-project" hint={draftOn ? undefined : "Turn polling on to bind a project."}>
            <select
              id="clickup-list-project"
              class="select"
              value={draftProject}
              disabled={!draftOn}
              onChange={(e) => setDraftProject((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">No project</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </EditField>
        </EditGroup>
      </EditDialog>
    </>
  );
}
