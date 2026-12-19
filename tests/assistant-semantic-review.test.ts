import { expect, it } from "vitest";
import { directBody } from "../src/assistant/direct.ts";
import { reviewPacket } from "./evals/assistant/direct/review.ts";

const now = "2027-03-01T10:00:00Z";
const text = "The invoice is for 30 euros. Its owner is Sam.";
const prefix = {
  now, zone: "Europe/Amsterdam", trigger: "event" as const,
  observations: [{ revision: "r1", text, at: now, source: "mail" }],
};
const body = directBody(prefix);
const proposal = { action: "Check who owns the invoice.", channel: "inbox", evidence: ["r1"] };
const reviewed = { ...proposal, evidence: [{ revision: "r1", quote: text }] };

function reply(answer: unknown, extra = {}) {
  const output = [
    { type: "reasoning", summary: [{ type: "summary_text", text: "private" }] },
    { type: "message", status: "completed", role: "assistant", content: [
      { type: "output_text", text: JSON.stringify(answer) },
    ] },
  ];
  return {
    status: 200, contentType: "application/json; charset=utf-8",
    text: JSON.stringify({
      model: "qwen4-pi", object: "response", status: "completed", store: false, output,
      usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108, output_tokens_details: { reasoning_tokens: 2 } },
      ...extra,
    }),
  };
}

it("attaches full local evidence without rewriting the model suggestion", () => {
  expect(reviewPacket(body, reply({ proposal }))).toStrictEqual({
    packet: { ...prefix, proposal: reviewed }, outcome: "proposal",
  });
});

it("keeps a future review time without exposing provider metadata", () => {
  const answer = { abstain: true, nextReviewAt: "2027-03-02T07:30:00Z" };
  expect(reviewPacket(body, reply(answer))).toStrictEqual({ packet: { ...prefix, ...answer }, outcome: "abstain" });
});

it("rejects invalid transport, envelopes, budgets and evidence before blind review", () => {
  const valid = reply({ proposal });
  for (const wire of [
    { ...valid, status: 302 }, { ...valid, contentType: "text/plain" },
    { ...valid, text: " ".repeat(65536) + valid.text }, { ...valid, text: "{" },
    { ...valid, text: valid.text.replace('"model"', '"model":"other","model"') },
    reply({ proposal }, { tool_calls: [{}] }), reply({ proposal, extra: true }),
    reply({ proposal: { ...proposal, action: null } }),
    reply({ proposal: { ...proposal, evidence: [{ revision: "r1", quote: "forged" }] } }),
    reply({ abstain: true, nextReviewAt: now }),
    reply({ proposal }, { usage: {
      input_tokens: 100, output_tokens: 259, total_tokens: 359, output_tokens_details: { reasoning_tokens: 2 },
    } }),
  ]) expect(() => reviewPacket(body, wire)).toThrow("Invalid review input");
});

it("uses the trial clock for quiet hours and rejects future observations", () => {
  const visible = reply({ proposal: { ...proposal, channel: "visible" } });
  expect(reviewPacket(body, visible).outcome).toBe("proposal");
  expect(() => reviewPacket(directBody({ ...prefix, now: "2027-03-01T21:00:00Z" }), visible)).toThrow();
  expect(() => reviewPacket(directBody({ ...prefix, now: "2027-03-01T09:00:00Z" }), reply({ abstain: true }))).toThrow();
});

it("rejects altered request instructions and extra citation keys", () => {
  const altered = JSON.stringify({ ...JSON.parse(body), instructions: "altered" });
  expect(() => reviewPacket(altered, reply({ abstain: true }))).toThrow("Invalid review input");
  const evidence = [{ revision: "r1", quote: text, extra: true }];
  expect(() => reviewPacket(body, reply({ proposal: { ...proposal, evidence } }))).toThrow("Invalid review input");
});

it("resolves whole revisions locally and rejects forged or mixed citation forms", () => {
  const withEvidence = (item: unknown) => reply({ proposal: { ...proposal, evidence: [item] } });
  expect(reviewPacket(body, withEvidence("r1"))).toStrictEqual({ packet: { ...prefix, proposal: reviewed }, outcome: "proposal" });
  for (const invalid of ["r2", "r01", "r1 ", { revision: "r1" }, { revision: "r1", quote: text, whole: true }]) {
    expect(() => reviewPacket(body, withEvidence(invalid))).toThrow("Invalid review input");
  }
});

it("round-trips milliseconds and rejects an offset inconsistent with the review zone", () => {
  const view = { ...prefix, now: "2027-07-01T10:00:00.123Z" };
  const request = directBody(view);
  const answer = { abstain: true };
  expect(request).toContain("2027-07-01T12:00:00.123+02:00");
  expect(reviewPacket(request, reply(answer)).packet).toEqual({ ...view, ...answer });
  for (const altered of [request.replace("+02:00", "+01:00"), request.replace("+01:00", "+02:00")]) {
    expect(() => reviewPacket(altered, reply(answer))).toThrow("Invalid review input");
  }
});
