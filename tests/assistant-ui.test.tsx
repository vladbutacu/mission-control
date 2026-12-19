import type { Express } from "express";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { expect, it } from "vitest";
import { registerAssistantSimulation } from "../src/server/routes/assistant.ts";
import type { AssistantSimulation } from "../src/shared/assistant-simulation.ts";
import { parseViewName, ui } from "../src/ui/app/state.ts";

it("keeps the assistant route closed unless the current shell opts in", () => {
  expect(parseViewName("assistant")).toBe("home");
  ui.assistantEnabled = true;
  try {
    expect(parseViewName("assistant")).toBe("assistant");
  } finally {
    ui.assistantEnabled = false;
  }
  expect(parseViewName("assistant")).toBe("home");
});

function fixture() {
  let data!: AssistantSimulation;
  registerAssistantSimulation({
    get(path, handler) {
      if (path === "/api/assistant") handler({}, {
        set() { return this; },
        json(value: AssistantSimulation) { data = structuredClone(value); }
      });
    }
  } as Express);
  return data;
}

async function display(data: AssistantSimulation | null) {
  const { Assistant } = await import("../src/ui/features/assistant/view.tsx");
  return renderToString(h(Assistant, { data, retry: () => {}, check: async () => data, initial: "decision" }));
}

it("renders current sources, a varied proposal and a disabled simulation", async () => {
  const data = fixture();
  data.proposal.title = "Studio visit";
  const html = await display(data);
  for (const text of ["Simulation", "Studio visit", "Supplier email", "Calendar", "delivery@example.com",
    'data-view="comparison"', 'data-view="preview"', "Discuss", "disabled"]) expect(html).toContain(text);
});

it("discards the entire generated view on invalid descriptions and keeps trusted evidence", async () => {
  const data = fixture();
  const raw = data.raw;
  for (data.raw of [
    raw.replace("Comparison", "Button"), raw.replace("Comparison", "<img src=x>"),
    raw.replace("Comparison", 'Comparison","action":"approve'),
    raw.replace("1.0", "2.0"), raw.replace("urn:", "remote:"),
    raw.replace("r1", "r9"), raw.replace("r1", "r0"), raw.replace('"r1"', '["r1"]'),
    raw.replace('"r1"', '"r1","r2"'), raw.replace('"root"', '"root","id":"root"'),
    raw + " ".repeat(2049)
  ]) {
    const html = await display(data);
    expect(html).toContain('class="fallback"');
    expect(html).toContain("Supplier email");
    expect(html).not.toMatch(/data-view|<img|remote:/);
  }
  data.raw = raw;
  expect(await display(data)).toContain('data-view="comparison"');
});

it("offers retry without disclosing invalid, revoked or stale data", async () => {
  for (const change of [
    { authorized: false }, { proposal: null }, { scope: { ...fixture().scope, revision: 2 } },
    { rows: [{ label: "Private", value: "Secret" }] }, { observations: [] }
  ]) {
    const html = await display(Object.assign(fixture(), change));
    expect(html).toContain("Retry");
    expect(html).not.toMatch(/Secret|delivery|approve|Supplier/i);
  }
  expect(await display(null)).toContain("Retry");
});

it("rejects expired or unbound evidence even when the surface falls back to trusted text", async () => {
  for (const validUntil of ["2026-12-17T08:05:00Z", "2026-12-17T08:00:00+01:00", "invalid", "2026-12-20"]) {
    const data = fixture();
    data.raw = "invalid";
    data.proposal.validUntil = validUntil;
    expect(await display(data)).toContain("Retry");
  }
  const data = fixture();
  data.scope.refs[2] = "r27";
  expect(await display(data)).toContain("Retry");
});

it("checks a fresh snapshot after pending reads settle, without rebinding a linked revision", async () => {
  const { simulationReader, sameRevision } = await import("../src/ui/features/assistant/reader.ts");
  const original = fixture();
  const revised = fixture();
  revised.proposal.revision = revised.scope.revision = 2;
  const responses = [original, revised, Object.assign(fixture(), { authorized: false })];
  const reader = simulationReader(async () => responses.shift() ?? null);
  const a = reader.read();
  const b = reader.read();
  expect(await a).toBe(original);
  expect(await b).toBe(original);
  expect(await reader.read()).toBe(revised);
  expect(sameRevision(original.proposal, revised.proposal)).toBe(false);
  expect(await reader.read()).toBeNull();
});

it("rechecks the linked revision before replying and rejects revoked or changed topics", async () => {
  const { checkedReply } = await import("../src/ui/features/assistant/reader.ts");
  const original = fixture();
  const topic = original.proposal;
  const revised = fixture();
  revised.proposal.revision = revised.scope.revision = 2;
  expect(await checkedReply(topic, async () => null)).toBe(false);
  expect(await checkedReply(topic, async () => revised)).toBe(false);
  expect(await checkedReply(topic, async () => original)).toBe(true);
  for (const state of ["deferred", "expired"] as const) {
    const closed = fixture();
    closed.proposal.state = state;
    expect(await checkedReply(topic, async () => closed)).toBe(false);
  }
});

it("shows only a matching local receipt in History and leaves Inbox empty", async () => {
  const data = fixture();
  const sessionId = crypto.randomUUID();
  data.feedback = { sessionId, receipt: null };
  expect(await display(data)).toContain("Local rating only");
  data.proposal.state = "rejected";
  data.feedback.receipt = {
    version: 1, sessionId, requestId: crypto.randomUUID(), proposalId: "delivery",
    expectedRevision: 1, decision: "dismiss", receivedAt: "2026-12-17T08:05:00.000Z"
  };
  const { Assistant } = await import("../src/ui/features/assistant/view.tsx");
  function panel(initial: "list" | "history") {
    return renderToString(h(Assistant, { data, initial, retry: () => {}, check: async () => data }));
  }
  expect(panel("list")).toContain("No open suggestions.");
  expect(panel("history")).toContain("Garden delivery");
  expect(panel("history")).toContain("Dismiss");
  expect(panel("history")).not.toContain("Would approve");
  data.feedback.receipt.expectedRevision = 2;
  expect(panel("history")).toContain("Retry");
});

it("removes the old preview and ratings from a withdrawn decision", async () => {
  const { withdrawnSimulation, withdrawal } = await import("../src/shared/assistant-simulation.ts");
  const data = withdrawnSimulation(fixture(), {
    sessionId: "11111111-1111-4111-8111-111111111111", receipt: null, withdrawal
  });
  const html = await display(data);
  expect(html).toContain("Advice withdrawn");
  expect(html).toContain("Your dentist appointment was cancelled.");
  expect(html).not.toMatch(/Discuss|Would approve|Dentist booked|Proposed reply|delivery@example/);
  const { Assistant } = await import("../src/ui/features/assistant/view.tsx");
  const history = renderToString(h(Assistant, { data, initial: "history", retry: () => {}, check: async () => data }));
  expect(history).toContain("History · 1");
  expect(history).toContain("Garden delivery");
  expect(history).toContain("Advice withdrawn");
  expect(history).not.toContain("Local rating");
  data.observations[1]!.tombstone = false;
  expect(await display(data)).toContain("Retry");
});

it("starts a fresh read on conflict even while the pre-cancellation snapshot is in flight", async () => {
  const { simulationReader } = await import("../src/ui/features/assistant/reader.ts");
  const original = fixture();
  const revised = fixture();
  revised.proposal.revision = revised.scope.revision = 2;
  const responses = [original, revised];
  const reader = simulationReader(async () => responses.shift() ?? null);
  const old = reader.read();
  const afterConflict = reader.read(true);
  expect(await old).toBe(original);
  expect(await afterConflict).toBe(revised);
});

it("shows deferred advice only in the Inbox and distinguishes both daylight-saving boundaries", async () => {
  const { wakeChoices, wakeLabel } = await import("../src/shared/assistant-simulation.ts");
  const zone = "Europe/Amsterdam";
  for (const [start, expected] of [
    ["2026-03-29T00:50:00Z", ["03:00 GMT+02:00", "03:15 GMT+02:00"]],
    ["2026-10-25T00:50:00Z", ["02:00 GMT+01:00", "02:15 GMT+01:00"]]
  ] as const) {
    const anchor = Date.parse(start);
    expect(wakeChoices(anchor, anchor + 3600000).map(time => wakeLabel(time, zone))).toEqual(expected);
  }
  expect(["2026-03-29T00:55", "2026-03-29T01:05", "2026-10-25T00:15", "2026-10-25T01:15"]
    .map(time => wakeLabel(time + ":00.000Z", zone))).toEqual([
      "01:55 GMT+01:00", "03:05 GMT+02:00", "02:15 GMT+02:00", "02:15 GMT+01:00"
    ]);
  const data = fixture();
  const sessionId = crypto.randomUUID();
  data.feedback = { sessionId, receipt: null };
  expect(await display(data)).toContain("Defer to 09:15 GMT+01:00");
  data.feedback.wake = {
    version: 1, sessionId, requestId: crypto.randomUUID(), proposalId: "delivery", expectedRevision: 1,
    decision: "defer", zone, wakeAt: "2026-12-17T08:15:00.000Z", consumedAt: null
  };
  data.proposal.state = "deferred";
  const { Assistant } = await import("../src/ui/features/assistant/view.tsx");
  function panel(initial: "chat" | "list") {
    return renderToString(h(Assistant, { data, initial, retry: () => {}, check: async () => data }));
  }
  expect(panel("list")).toContain("Deferred until 09:15 GMT+01:00");
  expect(panel("chat").split("<aside")[0]).not.toMatch(/dentist|proposed reply|Deferred|delivery/i);
  data.feedback.wake.consumedAt = data.feedback.wake.wakeAt;
  data.proposal.state = "pending";
  data.simulatedNow = Date.parse(data.feedback.wake.wakeAt);
  expect(panel("chat").split("<aside")[0]).not.toMatch(/dentist|proposed reply|Deferred|delivery/i);
  expect(panel("list")).toContain("Garden delivery");
  expect(await display(data)).not.toContain("Defer to");
});

it("releases a stale preset only after checking the same pending session", async () => {
  const { passedPreset } = await import("../src/ui/features/assistant/reader.ts");
  const data = fixture();
  const sessionId = crypto.randomUUID();
  data.feedback = { sessionId, receipt: null };
  const request = { sessionId, wakeAt: "2026-12-17T08:15:00.000Z" };
  expect(passedPreset(request, null)).toBe(false);
  expect(passedPreset(request, data)).toBe(false);
  data.simulatedNow = Date.parse(request.wakeAt);
  expect(passedPreset(request, data)).toBe(true);
  const html = await display(data);
  expect(html).not.toContain("Defer to 09:15");
  expect(html).toContain("Defer to 09:30");
  data.feedback.sessionId = crypto.randomUUID();
  expect(passedPreset(request, data)).toBe(false);
});

it("keeps earlier linked answers closed after wake and permits a new discussion", async () => {
  const { linkedAnswer } = await import("../src/ui/features/assistant/reader.ts");
  const data = fixture();
  const sessionId = crypto.randomUUID();
  const consumedAt = "2026-12-17T08:16:00.000Z";
  data.feedback = { sessionId, receipt: null, wake: {
    version: 1, sessionId, requestId: crypto.randomUUID(), proposalId: "delivery", expectedRevision: 1,
    decision: "defer", zone: "Europe/Amsterdam", wakeAt: "2026-12-17T08:15:00.000Z", consumedAt
  } };
  expect(linkedAnswer(data, data.proposal, null)).toBe("This suggestion was deferred.");
  expect(linkedAnswer(data, data.proposal, consumedAt)).toContain("delivery@example.com");
  data.proposal.state = "withdrawn";
  expect(linkedAnswer(data, data.proposal, consumedAt)).toBe("Advice withdrawn");
});
