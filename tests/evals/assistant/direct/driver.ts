import { hash } from "node:crypto";
import { directBody, infer } from "../../../../src/assistant/direct.ts";
import type { Timeline } from "../corpus/evaluator.ts";
import { budget, quietHours, replay, type Trial, type View } from "../trial/replay.ts";

const digest = "ca0ecafb19d5cb5578e7b6d57c9e92cbcd98e75a116af65b007dcff614f4674c";

export function requestBody(view: View) {
  return directBody(view);
}

export async function runDirect(serialized: string, transport: Parameters<typeof infer>[2]) {
  if (typeof serialized !== "string" || hash("sha256", serialized) !== digest) throw Error("Unapproved development input");
  const timelines: Timeline[] = JSON.parse(serialized);
  const trials: Trial[] = [];
  for (const input of timelines) {
    let next = Infinity;
    trials.push(await replay(input, "direct", async view => {
      if (view.trigger === "tick" && Date.parse(view.now) < next) return {};
      const response = await infer(view, quietHours(view.now), transport, budget.timeoutMs);
      next = "nextReviewAt" in response && response.nextReviewAt ? Date.parse(response.nextReviewAt) : Infinity;
      return response;
    }));
  }
  return trials;
}
