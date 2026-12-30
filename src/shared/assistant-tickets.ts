export type TicketDraft = {
  projectId: string;
  workflowId: string;
  title: string;
  request: string;
  criteria: string[];
  existingId?: string;
};
export type TicketOption = { id: string; name: string };
export type TicketSettings = {
  projects: (TicketOption & { granted: boolean })[];
  workflows: TicketOption[];
};
export type TicketPreview = {
  ref: string;
  draft: TicketDraft;
  project: string;
  workflow: string;
  matches: TicketOption[];
};
export type TicketLink = { id: string; title: string; url: string };
export type TicketAssociation = { ref: string; link: TicketLink };
export type TicketFollowup = { ref: string; task: TicketOption; environments: string[];
  selection: { environment: string; milestone: "merged" | "deployed" | "validated" };
  fingerprint: string; body: string; supportingEvents: string[]; qualified: boolean };
export type TicketFollowupOptions = { ref: string; task: TicketOption; environments: string[];
  selection?: { environment: string; milestone: TicketFollowup["selection"]["milestone"] } };
export type TicketCommand =
  | { action: "settings" | "links" | "recoveries" }
  | { action: "origin-links"; chatId?: string; inboxRef?: string }
  | { action: "origin-associations"; chatId?: string; inboxRef?: string }
  | { action: "unlink"; ref: string }
  | { action: "followup-options"; ref: string }
  | { action: "followup"; ref: string; environment: string; milestone: TicketFollowup["selection"]["milestone"]; body?: string }
  | { action: "reply-preview"; ref: string; environment: string; milestone: TicketFollowup["selection"]["milestone"]; fingerprint: string; body: string }
  | { action: "grant-preview" | "revoke"; projectId: string }
  | { action: "grant"; ref: string }
  | { action: "preview"; draft: TicketDraft }
  | { action: "confirm"; ref: string; retain: boolean; inboxRef?: string; chatId?: string };
export type TicketRecovery = { ref: string; draft: TicketDraft };
export type TicketResponse = TicketRecovery[] | TicketSettings | TicketPreview | TicketFollowup | TicketFollowupOptions | TicketAssociation[] | TicketLink[] | TicketLink | { ref: string; name: string } | null;
export type TicketControl = (command: TicketCommand) => Promise<TicketResponse>;
