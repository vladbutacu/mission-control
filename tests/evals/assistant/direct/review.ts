import { decode } from "../../../../src/assistant/direct-reply.ts";
import { directBody } from "../../../../src/assistant/direct.ts";
import { quietHours, type View } from "../trial/replay.ts";

type Reply = { status: number; contentType: string; text: string };
function check(condition: unknown): asserts condition {
  if (!condition) throw Error("Invalid review input");
}

function present(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function utcInstant(value: string) {
  check(typeof value === "string" && Number.isFinite(Date.parse(value)));
  const utc = new Date(value).toISOString();
  return value.includes(".") ? utc : utc.replace(".000Z", "Z");
}

// Only the synthetic trial broker can establish that this request was allowlisted.
export function reviewPacket(body: string, reply: Reply) {
  check(reply.status === 200 && reply.contentType?.split(";")[0]?.trim().toLowerCase() === "application/json" &&
    typeof reply.text === "string" && Buffer.byteLength(reply.text) <= 65536);
  const request = JSON.parse(body);
  const input: View = JSON.parse(request.input[0].content[0].text);
  check(input.zone === "Europe/Amsterdam" &&
    (input.trigger === "tick" || input.trigger === "event"));
  input.now = utcInstant(input.now);
  const now = Date.parse(input.now);
  for (const observation of input.observations) {
    observation.at = utcInstant(observation.at);
    check(present(observation.text) && present(observation.source) && Date.parse(observation.at) <= now);
  }
  check(directBody(input) === body);
  const decoded = decode(reply.text, input, quietHours(input.now));
  check(!decoded.error);
  if (decoded.proposal) {
    const { action, channel, evidence } = decoded.proposal;
    return { packet: { ...input, proposal: { action, channel, evidence } }, outcome: "proposal" };
  }
  const next = decoded.nextReviewAt;
  return { packet: { ...input, abstain: true, ...(next && { nextReviewAt: next }) }, outcome: "abstain" };
}
