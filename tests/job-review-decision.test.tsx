// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { JobReviewDecision } from "../src/ui/features/autonomy/job-review-decision.tsx";
import * as api from "../src/ui/data/api.ts";

it("requires external verification and checks authoritative state after a lost response", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const resolved = vi.fn();
  const request = vi.spyOn(api, "api").mockRejectedValueOnce(Error("Lost response"))
    .mockResolvedValueOnce({ status: "resolved", decision: "retry", token: "token" });
  try {
    act(() => render(h(JobReviewDecision, { id: "review", token: "token", onResolved: resolved }), host));
    const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text)!;
    act(() => button("Allow a later retry").click());
    expect(button("Confirm decision").disabled).toBe(true);
    act(() => host.querySelector("input")!.click());
    expect(button("Confirm decision").disabled).toBe(false);
    await act(async () => { button("Confirm decision").click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(request).toHaveBeenNthCalledWith(1, "/api/autonomy/reviews/review/resolve", {
      method: "POST", body: JSON.stringify({ token: "token", decision: "retry", evidence: "no_effect" })
    });
    expect(request).toHaveBeenNthCalledWith(2, "/api/autonomy/reviews/review");
    expect(resolved).toHaveBeenCalledOnce();
  } finally {
    act(() => render(null, host));
    host.remove();
    request.mockRestore();
  }
});

it("does not treat a competing retry as a confirmed completion", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const resolved = vi.fn();
  const request = vi.spyOn(api, "api").mockResolvedValueOnce({ status: "resolved", decision: "retry", token: "token" })
    .mockResolvedValueOnce({ status: "resolved", decision: "retry", token: "token" });
  try {
    act(() => render(h(JobReviewDecision, { id: "review", token: "token", onResolved: resolved }), host));
    const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text)!;
    act(() => button("Record completion").click());
    act(() => host.querySelector("input")!.click());
    await act(async () => { button("Confirm decision").click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(resolved).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Another operator permitted a later retry");
  } finally {
    act(() => render(null, host));
    host.remove();
    request.mockRestore();
  }
});
