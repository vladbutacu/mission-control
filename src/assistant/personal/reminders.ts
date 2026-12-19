import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { localInstant } from "../../core/time/local-instant.ts";
import { localTimeOptions, nextOccurrence } from "../../core/time/recurrence.ts";
import { exact, integer, label } from "../../memory/engine.ts";
import { viewerInput } from "../service/viewer-input.ts";
import { namedZone, quietHours as quiet } from "./reminder-time.ts";
import { advanceNotice, type Delivery, type Notice, type RecordState } from "../service/memory/attention.ts";
import type { PersonalAdvice, PersonalReminder, ReminderEdit, ReminderProposal } from "./contract.ts";
import type { Offer } from "./decisions.ts";
import type { PersonalSpace } from "./store.ts";
import { tool } from "./tools.ts";

export type Reminder = RecordState & { text: string; timeZone?: string; desktop?: "refused" | "handed-off"; late?: true };
type Change = { revision: number; edit?: ReminderEdit };

export async function reminderInput(req: IncomingMessage, action: "edit-reminder" | "remove-reminder"): Promise<Change | undefined> {
  if (action === "remove-reminder") {
    if (!Number(req.headers["content-length"])) return { revision: 1 };
    const value = await viewerInput(req);
    exact(value, "body");
    const revision = Number(value.body);
    if (integer(revision) && String(revision) === value.body) return { revision };
    return;
  }
  const edit: ReminderEdit = await viewerInput(req);
  exact(edit, "revision", "text", "date", "time", "timeZone", "due");
  if (!integer(edit.revision) || !integer(edit.due) || !label(edit.text) || /\p{Cc}/u.test(edit.text) ||
      typeof edit.date !== "string" || typeof edit.time !== "string" || !namedZone(edit.timeZone)) return;
  return { revision: edit.revision, edit };
}

function group(rows: Reminder[] | undefined, due: number) {
  return rows?.find(row => row.notice.from === due && row.notice.state === "queued")?.notice.ref ?? randomUUID();
}

function matchesTime({ date, time, timeZone, due }: ReminderEdit, original: number, zone: string) {
  try {
    // Keep seconds when retaining the same occurrence. A repeated hour can have another valid instant.
    if (timeZone === zone && Math.floor(due / 60_000) === Math.floor(original / 60_000)) {
      return due === original && localInstant(new Date(original).toISOString(), zone).slice(0, 16) === date + "T" + time;
    }
    return localTimeOptions(date, time, timeZone).includes(due);
  } catch { return false; }
}

export function changeReminder(space: PersonalSpace | undefined, ref: string, input: Change, zone: string, now: number) {
  const rows = space?.reminders;
  const row = rows?.find(item => item.notice.id === ref);
  if (!rows || !row || row.notice.revision !== input.revision) return false;
  const { edit } = input;
  if (!edit) {
    rows.splice(rows.indexOf(row), 1);
    return true;
  }
  const { due, timeZone } = edit;
  const text = edit.text.trim();
  const { notice } = row;
  if (notice.state !== "queued" || notice.from <= now || due <= now ||
      rows.some(item => item !== row && item.notice.from === due && item.text === text)) return false;
  if (!matchesTime(edit, notice.from, row.timeZone ?? zone)) return false;
  row.text = text;
  row.timeZone = timeZone;
  row.notice = { id: ref, ref: group(rows, due), revision: notice.revision + 1, from: due, until: due + 60_000, state: "queued" };
  return true;
}

export function morning(now: number, zone: string) {
  return nextOccurrence({ kind: "local", zone, time: "08:30", days: "daily" }, now);
}

export function reminderTool(offer: Offer, zone: string, desktop = false) {
  return tool("propose_reminder", "Offer one reminder at a specific instant when the user asks. Ask for clarification if needed.",
    { text: "What to remind the user about.", when: "RFC3339 timestamp including the offset or Z." },
    ["text", "when"], async args => {
      const text = String(args["text"]).trim();
      const when = String(args["when"]);
      const due = Date.parse(when);
      if (text.length > 1024 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(when) ||
          !Number.isFinite(due) || due <= Date.now()) throw Error("Future time required");
      offer({ ref: randomUUID(), kind: "reminder", text, due, quiet: quiet(due, zone), desktop });
      return { status: "Pending confirmation. No reminder has been scheduled." };
    });
}

export function saveReminder(space: PersonalSpace, proposal: ReminderProposal, now: number) {
  const { due: from, text } = proposal;
  if (from <= now || space.reminders?.some(row => row.notice.from === from && row.text === text)) return false;
  const notice: Notice = { id: randomUUID(), ref: group(space.reminders, from),
    revision: 1, from, until: from + 60_000, state: "queued" };
  (space.reminders ??= []).push({ notice, text });
  return true;
}

export function settleReminders(space: PersonalSpace, now: number, deferred?: ReadonlySet<Reminder>) {
  for (const row of space.reminders ?? []) {
    if (deferred?.has(row)) continue;
    const { notice, lease } = row;
    if (notice.state === "presented" || notice.state === "acknowledged") continue;
    if (notice.state === "uncertain" || notice.state === "expired") continue;
    if (now < notice.until && (!lease || now < lease)) continue;
    notice.state = notice.attemptedAt ? "uncertain" : "expired";
    delete row.holder;
    delete row.lease;
  }
}

function status(row: Reminder, now: number, zone: string): PersonalReminder {
  const { id: ref, from: due, until, state } = row.notice;
  if (row.desktop === "handed-off") {
    return { ref, revision: row.notice.revision, timeZone: row.timeZone ?? zone, text: row.text, due,
      state: "handed-off", ...(row.late && { late: true }) };
  }
  const shown = state === "acknowledged" || state === "presented";
  const missed = state === "expired" || state === "uncertain" || until <= now || (!shown && row.lease !== undefined && now >= row.lease);
  return { ref, revision: row.notice.revision, timeZone: row.timeZone ?? zone, text: row.text, due, state: shown ? (state === "presented" ? "shown" : "acknowledged") :
    missed ? "missed" : due > now ? "scheduled" : quiet(due, zone) || quiet(now, zone) ? "quiet" : "due" };
}

export function agenda(space: PersonalSpace | undefined, inbox: PersonalAdvice[] = [], zone: string, now = Date.now()) {
  const rows = space?.reminders ?? [];
  const reminders = rows.map(row => status(row, now, zone)).sort((a, b) => a.due - b.due);
  const due = rows.filter(row => row.notice.state !== "expired" && row.notice.state !== "uncertain" &&
    row.notice.from <= now && now < row.notice.until &&
    !quiet(row.notice.from, zone) && !quiet(now, zone));
  const notices = [...new Map(due.map(row => [row.notice.ref, row.notice])).values()];
  if (!inbox.length) return { reminders, notices };
  let at = morning(now - 48 * 3600_000, zone);
  for (let next = morning(at, zone); next <= now; next = morning(at, zone)) at = next;
  const refs = inbox.filter(row => row.at <= at).map(row => row.ref);
  return { reminders, notices, ...(refs.length && { briefing: { refs, at } }) };
}

export function reportNotice(req: Pick<IncomingMessage, "url" | "headers">, client: string, space: PersonalSpace | undefined, zone: string) {
  const row = space?.reminders?.find(row => row.notice.ref === req.headers["x-notice"]);
  const now = Date.now();
  if (!row || row.notice.from > now || row.notice.until <= now || quiet(row.notice.from, zone) || quiet(now, zone)) return;
  const permission = req.headers["x-permission"] as Delivery["permission"];
  const step = req.url?.slice("/v1/notices/".length) as Delivery["step"];
  const cutoff = quiet(now + 60_000, zone) ? now - (now % 60_000) + 60_000 : row.notice.until;
  const duration = advanceNotice({ now }, row, { client, step, permission, ref: row.notice.ref },
    Math.min(row.notice.until, cutoff), client);
  if (duration) {
    for (const other of space?.reminders ?? []) {
      if (row === other || row.notice.ref !== other.notice.ref) continue;
      other.notice = { ...row.notice, id: other.notice.id, revision: other.notice.revision };
      if (row.holder) other.holder = row.holder;
      else delete other.holder;
      if (row.lease) other.lease = row.lease;
      else delete other.lease;
    }
  }
  return duration;
}
