import type { SlackSettings } from "../../shared/assistant-slack.ts";
import type { DriveSettings } from "../../shared/assistant-drive.ts";
import type { BriefingSettings } from "../../shared/assistant-briefing.ts";
import type { KnowledgeSettings } from "../../shared/assistant-knowledge.ts";
import type { ReplyTarget } from "../../connectors/google/gmail-reply.ts";
import type { EngineeringSettings } from "../../shared/assistant-engineering.ts";
import type { Notice } from "../service/memory/attention.ts";
import type { GoogleAccount, GoogleCalendar, GoogleMonitoring } from "../../shared/google-connectors.ts";

export type PersonalProfile = {
  slack?: SlackSettings;
  drive?: DriveSettings;
  engineering?: EngineeringSettings;
  briefings?: BriefingSettings;
  knowledge?: KnowledgeSettings;
  name: string;
  model: string;
  destination: string;
  timeZone: string;
  dashboard: string;
  sources: Pick<GoogleAccount, "providerId" | "email" | "calendars">[];
  accounts?: (Pick<GoogleAccount, "id" | "providerId" | "email" | "shared" | "reconnect"> & {
    group: string;
    calendars?: Pick<GoogleCalendar, "label" | "primary">[];
    monitoring?: GoogleMonitoring["state"];
  })[];
  context: string;
  inbox?: PersonalAdvice[];
  records?: PersonalRecord[];
  proposal?: PersonalProposal;
  receipt?: GoogleReceipt;
  reminders?: PersonalReminder[];
  routines?: PersonalRoutine[];
  notices?: Notice[];
  briefing?: { at: number; refs: string[] };
  previousGap?: boolean;
  monitoring?: "current" | "checking" | "delayed" | "gap" | "review-failed";
};

export function inboxCount({ monitoring, inbox, slack }: Pick<PersonalProfile, "monitoring" | "inbox" | "slack">) {
  return monitoring && monitoring !== "current" ? undefined : (inbox?.length ?? 0) + (slack?.mentions.length ?? 0);
}

export type PersonalAdvice = {
  ref: string;
  title: string;
  detail: string;
  at: number;
  source: { account: string; provider: "Gmail" | "Calendar"; calendar?: string; summary?: string; when?: string };
};
export function memoryKey(text: string) {
  return text.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

type MemoryEntry = { ref: string; kind: "fact" | "preference" | "follow-up"; text: string };
export type MemoryProposal = MemoryEntry & {
  replace?: string;
  previous?: string;
  previousKind?: MemoryEntry["kind"];
  previousLinks?: string;
  connection?: {
    action: "add" | "remove";
    source: string;
    link: MemoryLink;
    snapshot: string;
    created: string[];
    context?: { name: string; text: string; ref: string; id: string }[];
  };
};
export type MemorySubject = { id: string; name: string };
export type MemoryLink = { subject: MemorySubject; relation: string; object: MemorySubject };
export type PersonalRecord = MemoryEntry & {
  links?: MemoryLink[];
  linkVersion?: string;
  unlinked?: boolean;
  reviewedLinks?: boolean;
  review?: "expired" | "conflict";
  nextCheck?: number;
  confirmedAt?: number;
  identities?: MemorySubject[];
  at: number; origin: "chat" | "correction"; chatId?: string; completed?: number;
  history?: { text: string; at: number; kind: MemoryEntry["kind"] }[];
};
export type ReminderProposal = { kind: "reminder"; ref: string; text: string; due: number; quiet: boolean; desktop?: boolean };
export type ReminderEdit = { revision: number; text: string; date: string; time: string; timeZone: string; due: number };
export type PersonalReminder = { revision?: number; timeZone?: string; ref: string; text: string; due: number;
  late?: true; state: "scheduled" | "due" | "quiet" | "missed" | "shown" | "acknowledged" | "handed-off" };
export type RoutineEdit = { text?: string; minutes: number; previousNext: number | null; next: number | null };
export type RoutineProposal = { kind: "routine"; ref: string; text: string; minutes: number; next: number | null;
  expires: number; replace?: string; renew?: true; prior?: Pick<PersonalRoutine, "minutes" | "state"> & { text?: string; next?: number | null } };
export type PersonalRoutine = { ref: string; text: string; minutes: number; next: number | null; expires: number;
  state: "active" | "paused"; renewal?: true; lastRun?: number; history: { at: number; description: string }[] };
export type GoogleChangeDraft = { kind: "mail"; account: string; to: string; subject: string; body: string; reply?: ReplyTarget } |
  { kind: "event"; account: string; calendar: string; event: string; title: string; from: string; until: string;
    start: string; end: string; startTimeZone: string; endTimeZone: string; attendees: string[]; notification: "none" | "all";
    conflicts: { title: string; from: string; until: string }[] };
export type GooglePreview = { ref: string; kind: "google"; allowed: boolean; change: GoogleChangeDraft };
export type GoogleReceipt = { state: "verified" | "unverified" | "stale" | "rejected"; kind: GoogleChangeDraft["kind"]; at: number;
  reply?: { target: ReplyTarget; account: string; intent: string; bodyHash: string };
  move?: { intent: string; account: string; calendarId: string; event: string; start: string; end: string; version: string } };
export type PersonalProposal = MemoryProposal | ReminderProposal | RoutineProposal | GooglePreview;
export type PersonalOperation = "dismiss" | "confirm" | "cancel" | "correct" | "forget" | "unlink" | "keep" | "complete" | "edit-reminder" | "remove-reminder" |
  "edit-routine" | "pause" | "resume" | "renew" | "remove-routine" | "revise" | "reconcile";
export type PersonalAction = (action: PersonalOperation, ref: string, body?: string | ReminderEdit | RoutineEdit) => Promise<void>;
