import { SchedulePlugin, type ScheduleGrant } from "../src/assistant/schedule.ts";

const grant: ScheduleGrant = {
  owner: "alice", revision: 1, action: "review-private-inbox", minMinutes: 5,
  expiresAt: 86_400_000, maxRules: 1, runBudget: 2,
};
const args = { purpose: "Review unread mail", intervalMinutes: 5 };

describe("Private schedule simulation", () => {
  it("previews three occurrences and activates the first one", () => {
    const plugin = new SchedulePlugin("alice", () => 0, () => grant);
    expect(plugin.create("request", args)).toMatchObject({
      status: "active", revision: 1, nextRun: 300_000, preview: [300_000, 600_000, 900_000],
    });
  });
});

describe("Private schedule policy", () => {
  let now = 0;
  let policy: ScheduleGrant | null;
  const open = (snapshot?: string) => new SchedulePlugin("alice", () => now, () => policy, snapshot);

  beforeEach(() => {
    now = 0;
    policy = { ...grant };
  });

  it("only accepts the two inert fields and an active scoped human grant", () => {
    const plugin = open();
    for (const bad of [null, [], { ...args, owner: "bob" }, { ...args, command: "run" },
      { ...args, purpose: " " }, { ...args, purpose: "x".repeat(161) },
      ...[4, 5.5, "5", Infinity, 1441].map(intervalMinutes => ({ ...args, intervalMinutes }))]) {
      expect(() => plugin.create("request", bad)).toThrow();
    }
    for (const invalid of [null, { ...grant, owner: "bob" }, { ...grant, expiresAt: 0 },
      { ...grant, minMinutes: 6 }, { ...grant, runBudget: 0 }]) {
      policy = invalid;
      expect(() => plugin.create("request", args)).toThrow();
    }
    expect(plugin.list()).toEqual([]);
  });

  it("coalesces missed checks and fences duplicate attempts after restart", () => {
    const plugin = open();
    const rule = plugin.create("request", args);
    expect(plugin.create("request", args)).toEqual(rule);
    expect(() => plugin.create("request", { ...args, purpose: "other" })).toThrow();
    expect(() => plugin.create("extra", { ...args, purpose: "other" })).toThrow();
    now = 620_000;
    expect(plugin.tick()).toMatchObject([{ occurrence: 600_000, revision: 1 }]);
    const restored = open(plugin.snapshot());
    expect(restored.tick()).toEqual([]);
    expect(restored.create("request", args).nextRun).toBe(900_000);
    now = 900_000;
    expect(restored.tick()).toHaveLength(1);
    now = 1_200_000;
    expect(open(restored.snapshot()).tick()).toEqual([]);
    expect(restored.receipts()).toHaveLength(2);
  });

  it("preserves revisions, rejects stale controls and never replays paused work", () => {
    const plugin = open();
    const { id } = plugin.create("request", args);
    plugin.control(id, 1, "pause");
    now = 300_000;
    expect(plugin.tick()).toEqual([]);
    expect(() => plugin.control(id, 1, "resume")).toThrow();
    expect(plugin.control(id, 2, "resume").nextRun).toBe(600_000);
    plugin.control(id, 3, "remove");
    expect(open(plugin.snapshot()).control(id, 4, "undo")).toMatchObject({
      revision: 5, status: "active", history: [
        { change: "create" }, { change: "pause" }, { change: "resume" }, { change: "remove" }, { change: "undo" },
      ],
    });
  });

  it("requires the original grant at wake and reactivation", () => {
    const plugin = open();
    const { id } = plugin.create("request", args);
    const snapshot = plugin.snapshot();
    now = 300_000;
    for (const invalid of [null, { ...grant, revision: 2 }, { ...grant, expiresAt: now }]) {
      policy = invalid;
      const restored = open(snapshot);
      expect(restored.tick()).toEqual([]);
      expect(restored.list()[0]).toMatchObject({ status: "paused", nextRun: null });
      expect(() => restored.control(id, 2, "resume")).toThrow();
    }
  });

  it("rejects a second active copy and suppresses repeated occurrences after clock rollback", () => {
    policy = { ...grant, maxRules: 2 };
    const plugin = open();
    const { id } = plugin.create("first", args);
    expect(() => plugin.create("second", args)).toThrow();
    now = 300_000;
    expect(plugin.tick()).toHaveLength(1);
    plugin.control(id, 1, "pause");
    now = 0;
    plugin.control(id, 2, "resume");
    now = 300_000;
    expect(open(plugin.snapshot()).tick()).toEqual([]);
  });

  it("shares the budget across schedules and stops displaying unavailable runs", () => {
    policy = { ...grant, maxRules: 2, runBudget: 1 };
    const plugin = open();
    plugin.create("first", args);
    plugin.create("second", { ...args, purpose: "Other review" });
    now = 300_000;
    expect(plugin.tick()).toHaveLength(1);
    expect(plugin.list().map(rule => rule.nextRun)).toEqual([null, null]);
  });

  it("rejects malformed receipts before they can reset a spent budget", () => {
    policy = { ...grant, runBudget: 1 };
    const plugin = open();
    plugin.create("first", args);
    now = 300_000;
    expect(plugin.tick()).toHaveLength(1);
    expect(() => open(plugin.snapshot()).create("second", args)).toThrow("outside grant");
    const snapshot = JSON.parse(plugin.snapshot());
    for (const edit of [{ grantRevision: "1" }, { grantRevision: 2 }, { id: "unknown" },
      { revision: 2 }, { action: "send" }, { occurrence: 1 }, { at: 299_999 }]) {
      const runs = [{ ...snapshot.runs[0], ...edit }];
      expect(() => open(JSON.stringify({ ...snapshot, runs }))).toThrow("Invalid stored receipt");
    }
  });

  it("rejects foreign and incompatible snapshots", () => {
    const plugin = open();
    plugin.create("request", args);
    expect(() => open(plugin.snapshot().replaceAll("alice", "bob"))).toThrow();
    expect(() => open(plugin.snapshot().replace("review-private-inbox", "send"))).toThrow();
  });
});
