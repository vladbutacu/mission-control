import type { GoogleProvider } from "./google-connectors.ts";

export type DailyCounts = {
  source: GoogleProvider;
  unit: "messages" | "events";
  timeZone: string;
  from: string;
  through: string;
  asOf: string;
  provenance: { account: string; calendar?: string }[];
  days: { date: string; value: number | null; coverage: "complete" | "partial" | "unavailable" }[];
};
