import { afterEach, describe, expect, it } from "vitest";
import { startHandoff } from "../scripts/update-handoff.mjs";

let close: (() => void) | undefined;
afterEach(() => close?.());
describe("update handoff", () => {
  it("requires the capability and same origin before acknowledging the initiating tab", async () => {
    const handoff = await startHandoff({ capability: "a".repeat(43), status: () => ({ stage: "handoff" }) });
    close = handoff.close;
    const origin = handoff.origin;
    const denied = await fetch(origin + "/status", { headers: { authorization: "Bearer wrong" } });
    expect(denied.status).toBe(403);
    const cross = await fetch(origin + "/ack", { method: "POST", headers: {
      authorization: "Bearer " + "a".repeat(43), origin: "http://example.org"
    } });
    expect(cross.status).toBe(403);
    expect(handoff.acknowledged()).toBe(false);
    const ack = await fetch(origin + "/ack", { method: "POST", headers: {
      authorization: "Bearer " + "a".repeat(43), origin
    } });
    expect(ack.status).toBe(204);
    expect(handoff.acknowledged()).toBe(true);
    const status = await fetch(origin + "/status", { headers: { authorization: "Bearer " + "a".repeat(43) } });
    expect(await status.json()).toEqual({ stage: "handoff" });
  });
});
