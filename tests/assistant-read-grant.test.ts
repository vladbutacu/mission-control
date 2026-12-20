import { expect, it, vi } from "vitest";
import { reviewChange } from "../src/assistant/worker.ts";
import { createWork, type WorkState } from "../src/assistant/work.ts";
import type { Wake } from "../src/assistant/investigate.ts";

it("rechecks source enrollment after inference before using a requested record", async () => {
  let state = createWork();
  const store = { load: () => state, commit: (_version: number, next: WorkState) => state = next };
  const wake: Wake = {
    now: "2027-01-03T08:00:00.000Z", trigger: { id: "change", text: "New update" },
    sources: { tasks: [{ id: "item", text: "Private task" }] },
  };
  const send = vi.fn().mockImplementationOnce(async () => {
    delete wake.sources.tasks;
    return { status: 200, contentType: "application/json", text: JSON.stringify({
      object: "response", model: "qwen4-pi", store: false, status: "completed",
      output: [{ type: "function_call", status: "completed", call_id: "one", name: "read_tasks", arguments: "{}" }],
      usage: { input_tokens: 100, output_tokens: 32, total_tokens: 132, output_tokens_details: { reasoning_tokens: 1 } },
    }) };
  }).mockRejectedValue(new Error("sent after revocation"));
  await expect(reviewChange(store, wake, send)).rejects.toThrow("revoked");
  expect(send).toHaveBeenCalledOnce();
  expect(state.incomplete).toBe(true);
});
