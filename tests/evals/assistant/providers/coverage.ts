import { cursor } from "./source.ts";
import { isDeepStrictEqual } from "node:util";
import type { Coverage } from "./replay.ts";

// Independent inventory for this synthetic capture. Live scopes need provider-side evidence.
export const transitions = {
  gmail: ["101", "110", "120", "130"],
  calendar: ["sync1", "sync2", "sync3", "sync4"],
};
const inventory = {
  gmail: { id: "parcel", revisions: ["101", "101", "101", "130"] },
  calendar: { id: "instance", revisions: ["v1", "v2", "v2", "v4"] },
};

export function inventoryCheck(alternate = false): Coverage {
  return (grant, provider, old, pages, received, result) => {
    const tokens = transitions[provider].map(value => cursor(grant, provider, value));
    const previous = tokens.indexOf(old.checkpoint ?? "");
    if ((old.checkpoint && previous < 0) || pages < 2) return false;
    const index = old.rebuild ? 2 : previous === -1 ? 0 : previous === 0 ? 1 : 3;
    const expected = inventory[provider];
    const id = alternate ? (provider === "gmail" ? "letter" : "visit") : expected.id;
    const item = received.get(id);
    const payload = provider === "gmail"
      ? { thread: "order", start: "2026-12-14T09:00:00.000Z", end: "2026-12-14T11:00:00.000Z" }
      : { series: "series", original: "2026-12-14T08:00:00.000Z", timeZone: "Europe/Amsterdam",
        start: alternate ? "2026-12-14T11:00:00.000Z" :
          index === 0 ? "2026-12-14T10:30:00.000Z" : "2026-12-14T10:00:00.000Z",
        end: "2026-12-14T11:30:00.000Z" };
    return !(old.rebuild && previous === 3) && result.checkpoint === tokens[index] &&
      result.through === "2026-12-13T07:00:00.000Z" && received.size === 1 &&
      item !== undefined && item.revision === expected.revisions[index] &&
      item.observed === result.through && isDeepStrictEqual(item.payload, index === 3 ? null : payload) &&
      item.change === (index === 3 ? "delete" : "upsert");
  };
}
