export type GoogleProvider = "gmail" | "google-calendar";

export type GoogleCalendar = { id: string; label: string; primary: boolean; writable?: boolean; timeZone?: string };

type CheckStatus = {
  state: "checking" | "current" | "delayed" | "gap";
  checkedAt?: number;
};

export type GoogleMonitoring = CheckStatus & { calendars?: (CheckStatus & { id: string })[] };

export const verificationSubject = "Mission Control reply verification";

export type MailboxVerificationInput =
  | { action: "preview" }
  | { action: "send" | "cancel"; ref: string }
  | { action: "reconcile" };

export type MailboxVerificationResult =
  | { state: "preview"; ref: string; account: string; to: string; subject: string; body: string; thread: string; expiresAt: number }
  | { state: "verified" | "unconfirmed" | "rejected" | "cancelled" | "no-thread" | "stale"; thread?: string };

export type GoogleAccount = {
  id: string;
  group?: string;
  providerId: GoogleProvider;
  email: string;
  calendars: GoogleCalendar[];
  shared: boolean;
  replyAccess?: "connected" | "off";
  replyVerification?: "required" | "unconfirmed" | "verified";
  calendarMoveAccess?: "connected" | "off";
  monitoring?: GoogleMonitoring;
  reconnect?: boolean;
};

export type GoogleSettings = {
  configured: boolean;
  canReplaceClient?: boolean;
  accounts: GoogleAccount[];
  sam?: { model: string; destination: string; id: string };
  drive?: { connected: boolean; email?: string; reconnect?: boolean };
};

export type GoogleAttempt = {
  status: "pending" | "connected" | "failed" | "cancelled";
  accountId?: string;
};
