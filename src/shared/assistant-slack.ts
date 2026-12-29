export type SlackChannel = { id: string; name: string; private: boolean };
export type SlackMention = {
  id: string;
  channelId: string;
  channelName: string;
  messageTs: string;
  threadTs: string;
  userId: string;
  author: string;
  text: string;
  at: string;
  url: string;
  replies: number;
  draft?: string;
  dismissed?: boolean;
};
export type SlackSavedState = {
  revision: number;
  workspaceId: string;
  workspace: string;
  userId: string;
  user: string;
  channels: SlackChannel[];
  selected: string[];
  interactive: boolean;
  monitoring: boolean;
  state: SlackSettings["state"];
  checkedAt?: string;
  accessCheckedAt?: number;
  enrolledAt: string;
  nextPollAt?: number;
  mentions: SlackMention[];
  lastVerifiedThread?: string;
  searchPage?: Record<string, number>;
  error?: string;
};
export type SlackSettings = {
  revision: number;
  connected: boolean;
  workspace?: string;
  channels: SlackChannel[];
  selected: string[];
  interactive: boolean;
  monitoring: boolean;
  destination: string;
  state: "disconnected" | "checking" | "current" | "delayed" | "gap";
  checkedAt?: string;
  mentions: SlackMention[];
  error?: string;
};
export type SlackInput =
  | { action: "preview"; token: string }
  | { action: "connect"; review: string; channelIds: string[]; interactive: boolean; monitoring: boolean }
  | { action: "configure"; revision: number; channelIds: string[]; interactive: boolean; monitoring: boolean }
  | { action: "refresh"; revision: number }
  | { action: "thread"; revision: number; id: string }
  | { action: "discuss"; revision: number; id: string; question: string }
  | { action: "dismiss"; revision: number; id: string }
  | { action: "draft"; revision: number; id: string; text: string }
  | { action: "disconnect"; revision: number };
export type SlackResponse = {
  settings?: SlackSettings;
  preview?: { review: string; workspace: string; account: string; channels: SlackChannel[]; destination: string; monitoring: boolean };
  thread?: { userId: string; text: string; at: string }[];
  answer?: string;
  error?: string;
};
