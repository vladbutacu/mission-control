import { useState } from "preact/hooks";
import type { SkillCategoryId } from "../../../core/catalog/skill-categories.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { CATEGORY_LABELS, MarkdownEditor } from "./detail.js";
import type { SkillBody } from "./list.js";

const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

export function NewSkillDialog({
  open,
  onClose,
  onCreated
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<SkillCategoryId>("other");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = Boolean(name || description || text);

  function reset(): void {
    setName("");
    setDescription("");
    setCategory("other");
    setText("");
    setError(null);
  }

  async function create(): Promise<void> {
    const trimmed = name.trim();
    if (!NAME_PATTERN.test(trimmed)) {
      setError("Use lower-case letters, digits and dashes, starting with a letter.");
      return;
    }
    if (!description.trim()) {
      setError("Add a one-line description so agents know when to use it.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api<SkillBody>("/api/skills", {
        method: "POST",
        body: JSON.stringify({ name: trimmed, description: description.trim(), category, content: text })
      });
      toast(`Created ${trimmed}.`, { tone: "success" });
      reset();
      onCreated(trimmed);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditDialog
      open={open}
      title="New skill"
      description="Skills are instructions agents follow. They are saved in your Mission Control data folder."
      primaryLabel="Create skill"
      busy={busy}
      dirty={dirty}
      error={error}
      onClose={() => {
        reset();
        onClose();
      }}
      onSubmit={create}
    >
      <EditGroup title="Skill">
        <EditField label="Name" htmlFor="new-skill-name" hint="Lower-case letters, digits and dashes, for example release-notes.">
          <input
            id="new-skill-name"
            class="input"
            autocomplete="off"
            spellcheck={false}
            value={name}
            onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
          />
        </EditField>
        <EditField label="Description" htmlFor="new-skill-description" hint="One line: when should an agent use it?">
          <input
            id="new-skill-description"
            class="input"
            value={description}
            onInput={(e) => setDescription((e.currentTarget as HTMLInputElement).value)}
          />
        </EditField>
        <EditField label="Category" htmlFor="new-skill-category">
          <select
            id="new-skill-category"
            class="select"
            value={category}
            onChange={(e) => setCategory((e.currentTarget as HTMLSelectElement).value as SkillCategoryId)}
          >
            {(Object.keys(CATEGORY_LABELS) as SkillCategoryId[]).map((id) => (
              <option key={id} value={id}>
                {CATEGORY_LABELS[id]}
              </option>
            ))}
          </select>
        </EditField>
      </EditGroup>
      <EditGroup title="Text">
        <EditField label="Skill text (Markdown)" htmlFor="new-skill-text">
          <MarkdownEditor id="new-skill-text" value={text} onInput={setText} />
        </EditField>
      </EditGroup>
    </EditDialog>
  );
}
