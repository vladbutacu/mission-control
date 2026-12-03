import { groupSkillsByCategory } from "../../../core/catalog/skill-categories.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { $ } from "@ui/shell/dom.js";
import {
  CatalogEmpty,
  CatalogListHead,
  CatalogNotice,
  CatalogSearch,
  CatalogStatus,
  useGuardedLoad
} from "@ui/shared/components/catalog-controls.js";
import { SkillDetail } from "./detail.js";
import { CATEGORY_ICONS, CatalogItem, Group, type Selection, type SkillBody, type SkillSummary, type SkillsResponse } from "./list.js";
import { NewSkillDialog } from "./new-skill-dialog.js";

const KERNEL_GROUP_ID = "__kernel";
const SCOPE = "Searches skill names and descriptions, and kernel section names";

let cached: SkillsResponse | null = null;

document.addEventListener("harness:refresh", () => {
  cached = null;
});
document.addEventListener("harness:refresh-render", () => {
  if ($("#skillsView")) cached = null;
});

function filterSkills(skills: SkillSummary[], query: string, textMatches: ReadonlySet<string>): SkillSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return skills;
  return skills.filter(
    (skill) =>
      skill.name.toLowerCase().includes(q) || skill.description.toLowerCase().includes(q) || textMatches.has(skill.name)
  );
}

/** Debounced value: the text search waits for a pause in typing. */
function useDebounced<T>(value: T, ms: number): T {
  const [out, setOut] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setOut(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return out;
}

function SkillsView({ data, onCreated }: { data: SkillsResponse; onCreated: (name: string) => void }) {
  const [query, setQuery] = useState("");
  const [searchText, setSearchText] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [creating, setCreating] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    // Start collapsed: every category group plus the kernel group, except the default pick's.
    const ids = new Set<string>([KERNEL_GROUP_ID]);
    for (const skill of data.skills) ids.add(skill.category);
    // The default pick is the first skill, so its group starts open.
    if (data.skills[0]) ids.delete(data.skills[0].category);
    return ids;
  });

  const q = query.trim();
  // Text search runs on the server and is guarded like detail loads: an older reply never wins.
  const debounced = useDebounced(q, 250);
  const textKey = searchText && debounced ? debounced : null;
  const text = useGuardedLoad<SkillsResponse>(textKey, (key) =>
    api<SkillsResponse>(`/api/skills?q=${encodeURIComponent(key)}`)
  );
  const textMatches = new Set(textKey && text.data?.textMatches ? text.data.textMatches : []);
  const filteredSkills = filterSkills(data.skills, query, textMatches);
  const groups = groupSkillsByCategory(filteredSkills);
  const kernelMatches = data.kernelSections.filter((section) => !q || section.toLowerCase().includes(q.toLowerCase()));
  const total = data.skills.length + data.kernelSections.length;
  const shown = filteredSkills.length + kernelMatches.length;
  const scope = searchText ? `${SCOPE}, and skill text.` : `${SCOPE}.`;

  function isExpanded(id: string): boolean {
    // A live search force-expands matching groups so a hit is never hidden.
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

  useEffect(() => {
    if (selection) return;
    const first = data.skills[0];
    if (first) setSelection({ kind: "skill", name: first.name });
  }, [data.skills, selection]);

  // Load the selected item's content; a late reply for an earlier pick is dropped.
  const loadKey = selection ? `${selection.kind}:${selection.name}` : null;
  const loaded = useGuardedLoad<SkillBody>(loadKey, (key) => {
    const [kind, ...rest] = key.split(":");
    const name = encodeURIComponent(rest.join(":"));
    return api<SkillBody>(kind === "skill" ? `/api/skills/${name}` : `/api/kernel/${name}`);
  });
  const retried = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // After a successful retry, move focus to the content the person asked for.
    if (loaded.status === "ready" && retried.current) {
      rootRef.current?.querySelector<HTMLElement>("[data-skill-detail]")?.focus();
    }
    if (loaded.status !== "loading") retried.current = false;
  }, [loaded.status]);
  const retry = () => {
    retried.current = true;
    loaded.retry();
  };

  const status = !q
    ? ""
    : shown
      ? `${filteredSkills.length} skill${filteredSkills.length === 1 ? "" : "s"} and ${kernelMatches.length} kernel section${kernelMatches.length === 1 ? "" : "s"} match “${q}”.`
      : `No skills or kernel sections match “${q}”.`;
  const detailStatus =
    loaded.status === "error" && selection
      ? `Could not load ${selection.name}. ${loaded.error ?? ""} Retry is available.`
      : loaded.status === "ready" && selection
        ? `${selection.name} loaded.`
        : "";
  const selectedSkill = selection?.kind === "skill" ? data.skills.find((s) => s.name === selection.name) : undefined;
  // Stacked layouts show the failure under the selected row; split layouts show it atop the detail (CSS picks one).
  const inlineNotice =
    loaded.status === "error" && selection ? (
      <div class="catalog-notice-slot is-rail">
        <CatalogNotice title={`Could not load ${selection.name}.`} message={loaded.error} onRetry={retry} />
      </div>
    ) : null;

  return (
    <div class="settings-embedded-panel catalog-view" id="skillsView" ref={rootRef}>
      <div class="catalog-shell">
        <aside class="catalog-rail">
          <CatalogListHead
            title="Skills"
            total={total}
            {...(q ? { shown } : {})}
            actions={
              <button type="button" class="btn btn-sm" onClick={() => setCreating(true)}>
                New skill
              </button>
            }
          />
          <CatalogSearch
            id="skillsFilter"
            label="Search skills and kernel sections"
            placeholder="Search skills and kernel sections"
            value={query}
            onInput={setQuery}
            scope={scope}
          >
            <label class="catalog-search-option">
              <input type="checkbox" checked={searchText} onChange={(e) => setSearchText((e.currentTarget as HTMLInputElement).checked)} />
              <span>Also search inside skill text</span>
            </label>
            {textKey && text.status === "error" ? (
              <p class="catalog-search-scope">Text search failed: {text.error}</p>
            ) : null}
          </CatalogSearch>
          <CatalogStatus message={status} />

          {groups.map(({ category, skills }) => (
            <Group
              key={category.id}
              label={category.label}
              count={skills.length}
              expanded={isExpanded(category.id)}
              onToggle={() => toggle(category.id)}
            >
              {skills.map((skill) => (
                <CatalogItem
                  key={skill.name}
                  iconName={CATEGORY_ICONS[skill.category]}
                  name={skill.name}
                  sub={textMatches.has(skill.name) && !skill.description.toLowerCase().includes(q.toLowerCase()) && !skill.name.includes(q.toLowerCase()) ? `Text mentions “${q}”` : skill.description}
                  selected={selection?.kind === "skill" && selection.name === skill.name}
                  onSelect={() => setSelection({ kind: "skill", name: skill.name })}
                >
                  {inlineNotice}
                </CatalogItem>
              ))}
            </Group>
          ))}

          {kernelMatches.length ? (
            <Group
              label="Kernel sections · read-only"
              count={kernelMatches.length}
              expanded={isExpanded(KERNEL_GROUP_ID)}
              onToggle={() => toggle(KERNEL_GROUP_ID)}
            >
              {kernelMatches.map((section) => (
                <CatalogItem
                  key={section}
                  iconName="file"
                  name={section}
                  sub="Kernel section"
                  selected={selection?.kind === "kernel" && selection.name === section}
                  onSelect={() => setSelection({ kind: "kernel", name: section })}
                >
                  {inlineNotice}
                </CatalogItem>
              ))}
            </Group>
          ) : null}

          {!groups.length && !kernelMatches.length ? (
            <CatalogEmpty
              noun="skills or kernel sections"
              query={query}
              searched={scope.replace(/^Searches /, "").replace(/\.$/, "")}
              onClear={() => setQuery("")}
            />
          ) : null}
        </aside>

        <main class="catalog-detail">
          <CatalogStatus message={detailStatus} />
          {selection ? (
            <SkillDetail key={loadKey} selection={selection} skill={selectedSkill} loaded={loaded} onRetry={retry} />
          ) : (
            <p class="catalog-empty">Select a skill to view it.</p>
          )}
        </main>
      </div>
      <NewSkillDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(name) => {
          setCreating(false);
          setSelection({ kind: "skill", name });
          onCreated(name);
        }}
      />
    </div>
  );
}

export function SkillsPanel() {
  const [data, setData] = useState<SkillsResponse | null>(cached);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (data) return;
    let cancelled = false;
    setError(null);
    void api<SkillsResponse>("/api/skills")
      .then((res) => {
        if (cancelled) return;
        if (!res) {
          setError("The server returned nothing.");
          return;
        }
        cached = res;
        setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [data, attempt]);

  if (error) {
    return (
      <div class="settings-embedded-panel catalog-view">
        <CatalogNotice title="Could not load skills." message={error} onRetry={() => setAttempt((n) => n + 1)} />
      </div>
    );
  }
  if (!data) return <p class="muted">Loading skills…</p>;
  return (
    <SkillsView
      data={data}
      onCreated={() => {
        // Reload the list so the new skill appears; selection was already set by the view.
        void api<SkillsResponse>("/api/skills").then((res) => {
          if (res) {
            cached = res;
            setData(res);
          }
        });
      }}
    />
  );
}
