type Draft = { request: string; projects: string[] };
type Version = { id: string; revision: number };
export type BriefingSchedule = Draft & Version & {
  paused: boolean;
  next: number | null;
  zone: string;
  history: { at: number; summary: string; failed: boolean }[];
};
export type BriefingSettings = {
  projects: { id: string; name: string }[];
  schedules: BriefingSchedule[];
};
export type BriefingPreview = {
  ref: string; projects: string[]; zone: string; next: number[]; expires: number;
  limit: number; destination: string; model: string;
};
export type BriefingResponse = {
  preview?: BriefingPreview;
  clarify?: string;
  sample?: string;
  settings?: BriefingSettings;
};
export type BriefingControl = (input:
  | ({ action: "preview"; replace?: Version } & Draft)
  | { action: "sample" | "confirm"; ref: string }
  | ({ action: "pause" | "resume" | "remove" } & Version)
) => Promise<BriefingResponse | null>;
