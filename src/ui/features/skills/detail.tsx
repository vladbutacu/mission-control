import { useState } from "preact/hooks";
import type { SkillCategoryId } from "../../../core/catalog/skill-categories.ts";
import { navigate } from "@ui/app/router.js";
import { withPending } from "@ui/shell/dom.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { renderMarkdown, stripFrontmatter } from "@ui/shared/lib/markdown.js";
import { CatalogNotice, type GuardedLoad } from "@ui/shared/components/catalog-controls.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRowList, FactRow } from "@ui/shared/components/edit-row.js";
import { CATEGORY_ICONS, Icon, type Selection, type SkillBody, type SkillSummary } from "./list.js";

const CATEGORY_LABELS: Record<SkillCategoryId, string> = {
  loop: "Agent loop",
  platform: "Harness platform",
  engineering: "Code & delivery",
  domain: "Domain workflows",
  other: "Other"
};

function sizeLabel(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** Edit / Preview toggle; Preview uses the same renderer as the detail. */
function MarkdownEditor({ id, value, onInput }: { id: string; value: string; onInput: (value: string) => void }) {
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  return (
    <div class="skill-editor">
      <div class="skill-editor-modes" role="group" aria-label="Editor mode">
        <button type="button" class="btn btn-sm" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>
          Edit
        </button>
        <button type="button" class="btn btn-sm" aria-pressed={mode === "preview"} onClick={() => setMode("preview")}>
          Preview
        </button>
      </div>
      {mode === "edit" ? (
        <textarea
          id={id}
          class="input skill-edit-textarea"
          spellcheck={false}
          value={value}
          placeholder="Write the skill in Markdown…"
          onInput={(e) => onInput((e.currentTarget as HTMLTextAreaElement).value)}
        />
      ) : (
        <div
          class="skill-doc message-body skill-editor-preview"
          tabIndex={0}
          aria-label="Preview"
          dangerouslySetInnerHTML={{ __html: renderMarkdown(value) }}
        />
      )}
    </div>
  );
}

export function SkillDetail({
  selection,
  skill,
  loaded,
  onRetry
}: {
  selection: Selection;
  skill: SkillSummary | undefined;
  loaded: GuardedLoad<SkillBody>;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [original, setOriginal] = useState("");
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const body = loaded.data ? stripFrontmatter(loaded.data.content) : "";
  const pluginSkill = skill?.source === "agentkit";
  const editable = skill?.source !== "mission-control" && !pluginSkill && selection.kind === "skill" && loaded.status === "ready";

  function openEditor(): void {
    if (!editable) return;
    setOriginal(body);
    setDraft(body);
    setError(null);
    setOpen(true);
  }

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const res = await api<SkillBody>(`/api/skills/${encodeURIComponent(selection.name)}`, {
        method: "PUT",
        body: JSON.stringify({ content: draft })
      });
      if (res) loaded.setData(res);
      setOpen(false);
      toast(`Saved ${selection.name}.`, { tone: "success" });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div class="catalog-detail-inner">
      {loaded.status === "error" ? (
        <div class="catalog-notice-slot is-detail">
          <CatalogNotice title={`Could not load ${selection.name}.`} message={loaded.error} onRetry={onRetry} />
        </div>
      ) : null}
      <header class="catalog-id-head">
        <span class="catalog-id-logo">
          <Icon name={selection.kind === "kernel" ? "file" : CATEGORY_ICONS[skill?.category ?? "other"]} size={26} />
        </span>
        <div class="catalog-id-text">
          <div class="catalog-id-title-row">
            <h2 class="catalog-id-title">{selection.name}</h2>
            <span class="catalog-badge">{selection.kind === "kernel" ? "Kernel section · read-only" : pluginSkill ? `AgentKit ${skill.version} · read-only` : skill?.source === "mission-control" ? `Mission Control${skill.version ? " " + skill.version : ""} · read-only` : "Operator skill"}</span>
            {skill ? <span class="catalog-badge">{CATEGORY_LABELS[skill.category]}</span> : null}
          </div>
          {skill?.practice ? <p class="catalog-id-account">AgentKit {skill.practiceVersion} · <code>{skill.practice}</code></p> : null}
          {pluginSkill && skill.sourceId !== skill.name ? <p class="catalog-id-account"><code>{skill.sourceId}</code></p> : null}
          {skill?.description ? <p class="catalog-id-account">{skill.description}</p> : null}
        </div>
      </header>

      <section class="skill-text-section" tabIndex={-1} data-skill-detail>
        <h3 class="edit-row-section-title">{selection.kind === "kernel" ? "Section text" : "Skill text"}</h3>
        <p class="edit-row-section-desc">
          {selection.kind === "kernel"
            ? "Kernel sections are policy shipped with Mission Control. They are read-only here."
            : skill?.source === "mission-control" || pluginSkill ? "Choose New skill to add your own version." : "Click the text to edit it. Name and category are kept."}
        </p>
        {loaded.status === "loading" ? (
          <div class="skill-text-card is-muted">Loading…</div>
        ) : loaded.status === "ready" ? (
          <div class={`skill-text-card${editable ? " is-editable" : ""}`} onClick={editable ? (e) => {
            // Links inside the preview keep working; any other click opens the editor.
            if (!(e.target as Element).closest("a")) openEditor();
          } : undefined}>
            <div class="skill-text-card-head">
              <span>Markdown · {sizeLabel(body)}</span>
              {editable ? (
                <button type="button" class="skill-text-edit" aria-label={`Edit skill text of ${selection.name}`} onClick={(e) => {
                  e.stopPropagation();
                  openEditor();
                }}>
                  Click to edit <Icon name="chevron-right" size={13} />
                </button>
              ) : null}
            </div>
            <div class="skill-doc message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(body) }} />
          </div>
        ) : (
          <div class="skill-text-card is-muted">Nothing to show until this loads.</div>
        )}
      </section>

      {selection.kind === "skill" && loaded.status === "ready" ? (
        <button type="button" class="btn btn-sm" onClick={event => void withPending(event.currentTarget, async () => {
          try {
            const ticket = await api<{ id: string }>("/api/proposals/compare-review-checks", {
              method: "POST", body: JSON.stringify({ planningSkill: selection.name })
            });
            if (ticket) navigate("task", ticket.id);
          } catch (error) {
            toast(error instanceof Error ? error.message : "Comparison failed.", { tone: "error" });
          }
        })}>Compare for Code Feature planning</button>
      ) : null}
      {editable ? (
        <EditDialog
          open={open}
          title={`${selection.name} · Skill text`}
          description="Markdown body. Name, description and category are kept when you save."
          primaryLabel="Save skill"
          busy={saving}
          dirty={draft !== original}
          error={error}
          onClose={() => setOpen(false)}
          onSubmit={save}
          advanced={
            <EditRowList title="Kept as is" description="Change these in the skill file's frontmatter.">
              <FactRow label="Name" value={selection.name} mono />
              <FactRow label="Description" value={skill?.description || "—"} />
              <FactRow label="Category" value={skill ? CATEGORY_LABELS[skill.category] : "—"} />
            </EditRowList>
          }
        >
          <EditGroup title="Text">
            <EditField label="Skill text (Markdown)" htmlFor="skill-edit-text">
              <MarkdownEditor id="skill-edit-text" value={draft} onInput={setDraft} />
            </EditField>
          </EditGroup>
        </EditDialog>
      ) : null}
    </div>
  );
}

export { CATEGORY_LABELS, MarkdownEditor };
