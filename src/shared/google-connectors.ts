export type GoogleProvider = "gmail" | "google-calendar";

export type GoogleCalendar = { id: string; label: string; primary: boolean };

type CheckStatus = {
  state: "checking" | "current" | "delayed" | "gap";
  checkedAt?: number;
};

export type GoogleMonitoring = CheckStatus & { calendars?: (CheckStatus & { id: string })[] };

export type GoogleAccount = {
  id: string;
  group?: string;
  providerId: GoogleProvider;
  email: string;
  calendars: GoogleCalendar[];
  shared: boolean;
  replyAccess?: "connected" | "off";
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
