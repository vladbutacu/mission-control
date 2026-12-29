import type { HarnessTask } from "@ui/app/types.js";

type Choice = "pin" | "up" | "down" | "snooze" | "dismiss" | "restore";
type Preference = { pinned?: boolean; rank?: number; until?: number; revision?: string };
type Preferences = Record<string, Preference>;
export type PriorityItem = Pick<HarnessTask, "id" | "projectId" | "updatedAt" | "forgeReview" | "workflowRun">;
export const priorityKey = "harness:attention-order";
export const priorityEvent = "harness:attention-order-changed";

function key(section: string, task: PriorityItem) {
  return JSON.stringify([section, task.projectId, task.id]);
}
function revision(task: PriorityItem) {
  return JSON.stringify([task.updatedAt, task.forgeReview?.headRevision, task.workflowRun?.planDecision?.version]);
}
function read(): Preferences {
  try {
    return JSON.parse(localStorage.getItem(priorityKey) ?? "{}") ?? {};
  } catch { return {}; }
}
function hidden(section: string, task: PriorityItem, pref?: Preference) {
  return section === "resumable" && pref?.revision === revision(task) && (pref.until === 0 || (pref.until ?? 0) > Date.now());
}

export function deferredTasks(tasks: HarnessTask[]) {
  const values = read();
  return tasks.filter(task => hidden("resumable", task, values[key("resumable", task)]));
}

export function preference(section: string, task: PriorityItem): Preference {
  return read()[key(section, task)] ?? {};
}

export function prioritize<T extends PriorityItem>(section: string, tasks: T[]): T[] {
  const values = read();
  const unique = new Map(tasks.map(t => [key(section, t), t]));
  return [...unique].filter(([id, task]) => !hidden(section, task, values[id]))
    .sort(([a],[b]) => Number(Boolean(values[b]?.pinned)) - Number(Boolean(values[a]?.pinned)) ||
      (values[a]?.rank ?? Infinity) - (values[b]?.rank ?? Infinity)).map(([,task]) => task);
}

export function changePriority(section: string, task: PriorityItem, tasks: PriorityItem[], action: Choice) {
  const values = read();
  const id = key(section, task);
  const choice = values[id] ??= {};
  if (action === "restore") {
    delete choice.until;
    delete choice.revision;
  } else if (action === "pin") choice.pinned = !choice.pinned;
  else if (action === "snooze" || action === "dismiss") {
    if (section !== "resumable") return;
    choice.revision = revision(task);
    choice.until = action === "dismiss" ? 0 : Date.now() + 3600000;
  } else {
    const ids = prioritize(section, tasks).map(t => key(section, t));
    const from = ids.indexOf(id);
    const to = from + (action === "up" ? -1 : 1);
    const other = ids[to];
    if (from < 0 || !other || !!values[other]?.pinned !== !!choice.pinned) return;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    ids.forEach((value, rank) => { (values[value] ??= {}).rank = rank; });
  }
  localStorage.setItem(priorityKey, JSON.stringify(values));
  document.dispatchEvent(new Event(priorityEvent));
}

export function watchPriorities(refresh: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    clearTimeout(timer);
    const now = Date.now();
    const next = Object.values(read()).reduce((when, p) => p?.until && p.until > now ? Math.min(when, p.until) : when, Infinity);
    if (Number.isFinite(next)) timer = setTimeout(update, next - now);
  }
  function update() {
    schedule();
    refresh();
  }
  document.addEventListener(priorityEvent, update);
  window.addEventListener("storage", event => { if (!event.key || event.key === priorityKey) update(); });
  schedule();
}
