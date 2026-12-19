import type { RunStore } from "../../assistant/automation-watch.ts";
import type { AutomationPlanner } from "../../assistant/automation.ts";
import { registerFeedback } from "./assistant-feedback.ts";
import type { Express } from "express";

import type { AssistantSimulation, Observation, Proposal } from "../../shared/assistant-simulation.ts";

const common = {
  account: "fixture1",
  revision: 1,
  observedAt: "2026-12-17T09:01:00+01:00",
  zone: "Europe/Amsterdam",
  tombstone: false
} as const;

const observations: Observation[] = [
  {
    ...common,
    source: "email",
    resource: "delivery",
    occurrence: "delivery1",
    changedAt: "2026-12-17T09:00:00+01:00",
    start: "2026-12-17T10:00:00+01:00",
    end: "2026-12-17T11:30:00+01:00",
    caption: "Supplier email · Thu 17 Dec, 09:00",
    label: "New delivery time",
    value: "10:00–11:30"
  },
  {
    ...common,
    source: "calendar",
    resource: "appointment",
    occurrence: "appointment1",
    changedAt: "2026-12-15T12:00:00+01:00",
    start: "2026-12-17T11:00:00+01:00",
    end: "2026-12-17T12:00:00+01:00",
    caption: "Calendar · Thu 17 Dec",
    label: "Dentist booked",
    value: "11:00–12:00"
  }
];

const proposal: Proposal = {
  id: "delivery",
  revision: 1,
  title: "Garden delivery",
  summary: "Overlaps your dentist appointment",
  brief: "Keep your dentist appointment and ask for Friday delivery. The supplier’s new slot overlaps your appointment from 11:00 to 11:30. Friday morning is free.",
  heading: "Keep the dentist appointment",
  suggestion: "Ask for Friday delivery",
  reason: "Friday morning is free. The supplier still needs to confirm.",
  destination: "delivery@example.com",
  from: "personal@example.com",
  detail: "Could you deliver on Friday 18 December between 09:00 and 12:00 instead? Please confirm the new slot.",
  limit: "No Gmail draft, email or booking change.",
  freshness: "Up to date",
  consequence: ["Overlap", "11:00–11:30"],
  evidence: observations.map(({ resource, revision }) => ({ resource, revision })),
  state: "pending",
  mode: "simulation",
  priority: "normal",
  validUntil: "2026-12-17T10:00:00+01:00"
};

const simulation: AssistantSimulation = {
  version: 1,
  mode: "simulation",
  authorized: true,
  observations,
  proposal,
  scope: { surfaceId: "answer1", refs: ["r0", "r1", "r2"], revision: proposal.revision },
  rows: [
    ...observations.map(({ label, value }) => ({ label, value })),
    { label: proposal.consequence[0], value: proposal.consequence[1] }
  ],
  raw: JSON.stringify({
    version: "1.0",
    createSurface: {
      surfaceId: "answer1",
      catalogId: "urn:mission-control:sam:1",
      components: [
        { id: "root", component: "Column", children: ["part0", "part1"] },
        { id: "part0", component: "Comparison", refs: ["r0", "r1"] },
        { id: "part1", component: "Preview", refs: ["r2"] }
      ]
    }
  })
};

export function registerAssistantSimulation(app: Express, feedbackRoot?: string, planner?: AutomationPlanner, store?: RunStore): void {
  app.get(["/api/state", "/api/state/shell"], (_req, res, next) => {
    res.set("X-Sam-Simulation", "1").set("Cache-Control", "no-store");
    next();
  });
  if (feedbackRoot && registerFeedback(app, feedbackRoot, simulation, planner, store)) return;
  app.get("/api/assistant", (_req, res) => {
    res.set("Cache-Control", "no-store").json(simulation);
  });
}
