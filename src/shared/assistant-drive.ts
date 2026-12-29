export type DriveDocument = {
  id: string;
  title: string;
  mimeType: string;
  modifiedTime: string;
  revisionId?: string;
  webViewLink: string;
  state: "current" | "changed" | "unavailable" | "unsupported";
  sharedProject?: string;
};

export type DriveSettings = {
  revision: number;
  connected: boolean;
  email?: string;
  destination: string;
  documents: DriveDocument[];
  pendingDocuments?: DriveDocument[];
  projects?: { ref: string; name: string; binding: string }[];
  attempt?: { id: string; url: string; status: "pending" };
  picker?: { url: string; nonce: string };
  error?: string;
};

export type DriveInput =
  | { action: "connect"; revision: number }
  | { action: "pending"; revision: number; id: string }
  | { action: "cancel"; revision: number; id: string }
  | { action: "refresh"; revision: number }
  | { action: "picker"; revision: number }
  | { action: "selection"; revision: number; nonce: string }
  | { action: "include"; revision: number; ids: string[] }
  | { action: "remove"; revision: number; id: string }
  | { action: "share"; revision: number; id: string; project: string; excerpt: string }
  | { action: "unshare"; revision: number; id: string }
  | { action: "disconnect"; revision: number };

export type DriveResponse = {
  settings?: DriveSettings;
  error?: string;
};
