import { vi } from "vitest";

import { createDesktopReminder } from "../src/assistant/personal/desktop-reminder.ts";

describe("desktop reminders", () => {
  it("disables the transport outside macOS", () => {
    expect(createDesktopReminder("linux", vi.fn())).toBeUndefined();
  });

  it("hands off generic alerts without including reminder details", async () => {
    const run = vi.fn().mockResolvedValue({});
    const notify = createDesktopReminder("darwin", run);
    const input = { count: 1, late: false, title: "Synthetic appointment" };
    expect(await notify?.(input)).toBe(true);
    expect(await notify?.({ ...input, count: 2, late: true })).toBe(true);
    expect(run.mock.calls).toEqual([
      [
        "/usr/bin/osascript",
        ["-e", 'display notification "A reminder is due. Open Schedule." with title "Mission Control"'],
        { timeout: 5000 },
      ],
      [
        "/usr/bin/osascript",
        ["-e", 'display notification "Late reminders. Open Schedule." with title "Mission Control"'],
        { timeout: 5000 },
      ],
    ]);
  });

  it.each(["ENOENT", "EACCES", "EPERM"])("allows fallback on spawn refusal %s", async (code) => {
    const error = Object.assign(new Error("spawn failed"), { code, syscall: "spawn /usr/bin/osascript" });
    const notify = createDesktopReminder("darwin", vi.fn().mockRejectedValue(error));
    expect(await notify?.({ count: 1, late: true })).toBe(false);
  });

  it.each([{ killed: true }, { signal: "SIGTERM" }, { code: 1 }, { code: "ENOENT" }, {}])(
    "preserves uncertain handoff errors %j",
    async (details) => {
      const error = Object.assign(new Error("unknown outcome"), details);
      const notify = createDesktopReminder("darwin", vi.fn().mockRejectedValue(error));
      await expect(notify?.({ count: 1, late: true })).rejects.toBe(error);
    },
  );
});
