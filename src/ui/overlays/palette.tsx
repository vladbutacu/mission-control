import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { $ } from "@ui/shell/dom.js";
import { findTask, isViewName, ui } from "@ui/app/state.js";
import { taskIsRunning, uiLegacyStatus } from "@ui/app/task-status.js";
import { navigate } from "@ui/app/router.js";
import { setTheme } from "@ui/app/state.js";
import { executeTaskAction, getPrimaryAction } from "@ui/shared/components/task-actions.tsx";
import { getRecentPaletteIds, recordPaletteRecent } from "./palette-recent.js";
import { rankHits } from "./palette-rank.ts";
import { bindDialogDismiss } from "./dialog.ts";
import { encodePaletteRecords } from "../workers/palette-records.ts";
import { useRustEngine } from "../workers/use-rust-engine.ts";

interface PaletteItem {
  section: string;
  id: string;
  label: string;
  meta?: string;
  perform: () => void | Promise<void>;
}

const dlg = (): HTMLDialogElement => $("#paletteDialog") as HTMLDialogElement;

function wrapPerform(item: PaletteItem): () => void | Promise<void> {
  return () => {
    recordPaletteRecent(item.id);
    return item.perform();
  };
}

function contextualTaskActions(): PaletteItem[] {
  const task = findTask(ui.taskId);
  if (!task || ui.view !== "task") return [];

  const out: PaletteItem[] = [];
  const primary = getPrimaryAction(task);
  if (primary) {
    out.push({
      section: "Task",
      id: `task-action-${primary.action}-${task.id}`,
      label: primary.label,
      meta: uiLegacyStatus(task),
      perform: () => executeTaskAction(task, primary.action)
    });
  }
  if (taskIsRunning(task) && task.runId && primary?.action !== "stop") {
    out.push({
      section: "Task",
      id: `task-action-stop-${task.id}`,
      label: "Stop",
      meta: uiLegacyStatus(task),
      perform: () => executeTaskAction(task, "stop")
    });
  }
  return out;
}

function build(): PaletteItem[] {
  const out: PaletteItem[] = [
    {
      section: "Actions",
      id: "act-new-task",
      label: "Create new task",
      meta: "N",
      perform: () => document.dispatchEvent(new CustomEvent("harness:new-task"))
    },
    {
      section: "Actions",
      id: "act-new-mem",
      label: "Capture memory",
      perform: () => document.dispatchEvent(new CustomEvent("harness:capture-memory"))
    },
    {
      section: "Actions",
      id: "act-toggle-theme",
      label: `Switch to ${ui.theme === "dark" ? "light" : "dark"} theme`,
      perform: () => {
        setTheme(ui.theme === "dark" ? "light" : "dark");
        document.dispatchEvent(new CustomEvent("harness:refresh-render"));
      }
    },
    ...(["home", "skills", "connectors", "workflows", "maintenance", "settings"] as const).map(
      (v) => ({
        section: "Navigate",
        id: `nav-${v}`,
        label: v === "home" ? "Go to home (attention)" : `Go to ${v}`,
        meta: v === "home" ? "g h" : `g ${v[0]}`,
        perform: () => {
          if (isViewName(v)) navigate(v);
        }
      })
    )
  ];

  out.push(...contextualTaskActions());

  for (const t of ui.data?.tasks ?? []) {
    out.push({
      section: "Tasks",
      id: `task-${t.id}`,
      label: t.title,
      meta: uiLegacyStatus(t),
      perform: () => navigate("task", t.id)
    });
  }
  return out.map((item) => ({ ...item, perform: wrapPerform(item) }));
}

function groupedList(list: PaletteItem[], searching: boolean): Array<[string, PaletteItem[]]> {
  const recentIds = new Set(searching ? [] : getRecentPaletteIds());
  const recent = list.filter((item) => recentIds.has(item.id));
  const grouped = new Map<string, PaletteItem[]>();
  for (const item of list) {
    if (recentIds.has(item.id)) continue;
    grouped.set(item.section, [...(grouped.get(item.section) ?? []), item]);
  }
  const sections: Array<[string, PaletteItem[]]> = [];
  if (recent.length) sections.push(["Recent", recent]);
  sections.push(...grouped);
  return sections;
}

function Palette({ items, close }: { items: PaletteItem[]; close: () => void }) {
  const engine = useRustEngine();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // Items in display order for the settled query. `null` until the engine answers a search.
  const [found, setFound] = useState<{ query: string; list: PaletteItem[] } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef(0);

  const term = query.trim();
  const ingested = useRef<Promise<unknown> | null>(null);

  useEffect(() => input.current?.focus(), []);

  // Load the items once the worker is up. Item ids in hits are positions in this array.
  useEffect(() => {
    if (!engine.ready) return;
    ingested.current = engine
      .ingestBuffer(encodePaletteRecords(items))
      .catch((err: unknown) => setFailed(err instanceof Error ? err.message : String(err)));
  }, [engine.ready, items]);

  useEffect(() => {
    if (!term || !engine.ready) return;
    const ticket = ++latest.current;
    void (async () => {
      try {
        await ingested.current;
        const { hits } = await engine.searchBatch({ term, limit: items.length });
        // A newer keystroke owns the list; drop this answer.
        if (ticket === latest.current) setFound({ query: term, list: rankHits(items, hits) });
      } catch (err) {
        if (ticket === latest.current) setFailed(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [term, items, engine.ready]);

  const error = failed ?? engine.error;
  const settled = term ? found?.query === term : true;
  // Until the engine answers, keep the previous list so the palette never flashes empty.
  const shown = term && found ? found.list : items;
  const current = Math.min(active, Math.max(0, shown.length - 1));
  const sections = groupedList(shown, term !== "");

  const choose = (item: PaletteItem | undefined): void => {
    if (!item) return;
    close();
    void Promise.resolve(item.perform());
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(Math.min(shown.length - 1, current + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(Math.max(0, current - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (settled) choose(shown[current]);
    } else if (event.key === "Escape") {
      close();
    }
  };

  return (
    <>
      <input
        ref={input}
        class="palette-input"
        id="paletteInput"
        placeholder="Search tasks, memory, actions… Press ? for shortcuts"
        value={query}
        onInput={(event) => {
          setQuery(event.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      <div class="palette-list">
        {error ? (
          <div class="palette-empty">Search is unavailable: {error}</div>
        ) : shown.length === 0 && settled ? (
          <div class="palette-empty">No matches.</div>
        ) : (
          sections.map(([section, entries]) => (
            <>
              <div class="palette-section">{section}</div>
              {entries.map((item) => (
                <div
                  key={item.id}
                  class={`palette-item ${item === shown[current] ? "active" : ""}`}
                  data-id={item.id}
                  onClick={() => choose(item)}
                >
                  <span>{item.label}</span>
                  {item.meta ? <span class="meta">{item.meta}</span> : null}
                </div>
              ))}
            </>
          ))
        )}
      </div>
    </>
  );
}

export function openPalette(): void {
  const d = dlg();
  bindDialogDismiss(d);
  const close = (): void => d.close();
  // Unmounting stops the worker, so the engine only lives while the palette is open.
  d.addEventListener("close", () => render(null, d), { once: true });
  render(<Palette items={build()} close={close} />, d);
  d.showModal();
}
