import { useCatalogState, useCatalogRail } from "@ui/shared/components/catalog-session.js";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";

import type { WorkflowDefinition } from "../../../core/workflows/types.ts";
import { groupWorkflowsByCategory } from "../../../core/catalog/workflow-categories.ts";
import { api } from "@ui/data/api.js";
import { icon } from "@ui/shell/icons.js";
import { ui } from "@ui/app/state.js";
import type { WorkflowSummary } from "@ui/app/types.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { CatalogEmpty, CatalogListHead, CatalogSearch, CatalogStatus } from "@ui/shared/components/catalog-controls.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { emptyWorkflow } from "./definition.js";
import { WorkflowDetail } from "./detail.js";
import { WorkflowRoutingMigration } from "./routing-migration.js";
import { WorkflowUpdates } from "./update-review.js";
import { WorkflowSettingsDialog } from "./workflow-dialogs.js";

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

function Group({
  label,
  count,
  expanded,
  onToggle,
  children
}: {
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ComponentChildren;
}) {
  return (
    <div class="catalog-group">
      <button type="button" class="catalog-group-head" aria-expanded={expanded} onClick={onToggle}>
        <span class="catalog-group-chevron">
          <Icon name="chevron-right" size={13} />
        </span>
        <span>{label}</span>
        <span class="catalog-group-count">{count}</span>
      </button>
      {expanded ? children : null}
    </div>
  );
}

/** "⋯" menu for rare list actions: sync bundled workflows, automatic routing. */
function MoreMenu({ syncing, onSync, onRouting }: { syncing: boolean; onSync: () => void; onRouting: () => void }) {
  return (
    <details class="catalog-more">
      <summary class="btn btn-sm" aria-label="More workflow actions">
        <Icon name="more-horizontal" size={14} />
      </summary>
      <div class="catalog-more-menu" role="group" aria-label="More workflow actions">
        <button type="button" class="catalog-more-item" disabled={syncing} onClick={(e) => {
          e.currentTarget.closest("details")?.removeAttribute("open");
          onSync();
        }}>
          {syncing ? "Syncing…" : "Sync bundled workflows"}
        </button>
        <button type="button" class="catalog-more-item" onClick={(e) => {
          e.currentTarget.closest("details")?.removeAttribute("open");
          onRouting();
        }}>
          Automatic routing…
        </button>
      </div>
    </details>
  );
}

function WorkflowsView() {
  const summaries = (ui.data?.workflows ?? []) as WorkflowSummary[];
  const [updateRevision, setUpdateRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const [routing, setRouting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const rail = useCatalogRail("workflows");
  const [query, setQuery] = useCatalogState("workflows.query", "");
  const [selectedId, setSelectedId] = useCatalogState("workflows.selection", "");
  const [collapsed, setCollapsed] = useCatalogState<Set<string>>("workflows.collapsed", () => {
    // Start collapsed except the group holding the default pick.
    const groups = groupWorkflowsByCategory(summaries);
    const first = summaries[0]?.id;
    return new Set(groups.filter((g) => !g.workflows.some((w) => w.id === first)).map((entry) => entry.category.id));
  });

  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () => summaries.filter((w) => !q || w.name.toLowerCase().includes(q) || w.id.toLowerCase().includes(q)),
    [summaries, q]
  );
  const groups = useMemo(() => groupWorkflowsByCategory(filtered), [filtered]);
  const names = useMemo(() => new Map(summaries.map(({ id, name }) => [id, name])), [summaries]);

  useEffect(() => {
    if (selectedId && summaries.some((w) => w.id === selectedId)) return;
    setSelectedId(summaries[0]?.id ?? "");
  }, [summaries, selectedId]);

  const selected = summaries.find((w) => w.id === selectedId);

  function isExpanded(id: string): boolean {
    return Boolean(q) || !collapsed.has(id);
  }

  function toggle(id: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function sync(): Promise<void> {
    if (syncing) return;
    setSyncing(true);
    try {
      const result = await api<{ synced: string[] }>("/api/workflows/sync", { method: "POST" });
      const count = result?.synced.length ?? 0;
      toast(`Synced ${count} bundled workflow${count === 1 ? "" : "s"} from the latest definitions.`, { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      errorToast((err as Error).message);
    } finally {
      setSyncing(false);
    }
  }

  async function create(def: WorkflowDefinition): Promise<void> {
    await api("/api/workflows", { method: "POST", body: JSON.stringify(def) });
    toast("Workflow created.", { tone: "success" });
    setCreating(false);
    setSelectedId(def.id);
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  return (
    <div class="settings-embedded-panel catalog-view">
      <div class="catalog-shell">
        <aside ref={rail} class="catalog-rail">
          <CatalogListHead
            title="Workflows"
            total={summaries.length}
            {...(q ? { shown: filtered.length } : {})}
            actions={
              <>
                <button class="btn btn-sm" type="button" onClick={() => setCreating(true)}>
                  New workflow
                </button>
                <MoreMenu syncing={syncing} onSync={() => void sync()} onRouting={() => setRouting(true)} />
              </>
            }
          />
          <WorkflowUpdates names={names} onReplaced={(id) => {
            if (selectedId === id) setUpdateRevision((revision) => revision + 1);
          }} />
          <CatalogSearch label="Search workflows" placeholder="Search workflows" value={query} onInput={setQuery} />
          <CatalogStatus
            message={
              q
                ? filtered.length
                  ? `${filtered.length} workflow${filtered.length === 1 ? "" : "s"} match “${query.trim()}”.`
                  : `No workflows match “${query.trim()}”.`
                : ""
            }
          />

          {groups.map(({ category, workflows }) => (
            <Group
              key={category.id}
              label={category.label}
              count={workflows.length}
              expanded={isExpanded(category.id)}
              onToggle={() => toggle(category.id)}
            >
              {workflows.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  class={`catalog-item${selectedId === w.id ? " is-selected" : ""}`}
                  data-workflow={w.id}
                  aria-pressed={selectedId === w.id}
                  onClick={() => setSelectedId(w.id)}
                >
                  <span class="catalog-item-logo">
                    <Icon name="workflow" size={15} />
                  </span>
                  <span class="catalog-item-meta">
                    <span class="catalog-item-name">{w.name}</span>
                    <span class="catalog-item-sub">
                      {w.id} · {w.supersededBy ? "Previous version" : `${w.stepIds.length} steps`}
                    </span>
                  </span>
                </button>
              ))}
            </Group>
          ))}

          {q && !groups.length ? (
            <CatalogEmpty noun="workflows" query={query} searched="workflow names and ids" onClear={() => setQuery("")} />
          ) : null}
        </aside>

        <main class="catalog-detail">
          {selected ? (
            <WorkflowDetail
              key={`${selected.id}:${updateRevision}`}
              summary={selected}
              {...(ui.data?.agentConfig ? { config: ui.data.agentConfig } : {})}
              onDeleted={() => setSelectedId("")}
            />
          ) : (
            <p class="catalog-empty">Select a workflow to preview it.</p>
          )}
        </main>
      </div>

      <WorkflowSettingsDialog open={creating} def={NEW_WORKFLOW} isNew onClose={() => setCreating(false)} onSave={create} />
      <EditDialog
        open={routing}
        readOnly
        title="Automatic routing"
        description="Convert provider choices in workflow files to author, reviewer or automatic defaults."
        onClose={() => setRouting(false)}
      >
        <WorkflowRoutingMigration />
      </EditDialog>
    </div>
  );
}

const NEW_WORKFLOW = emptyWorkflow();

export function WorkflowsPanel() {
  return <WorkflowsView />;
}
