import { fullWake } from "../src/autonomy/power.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { refreshForgeReviews } from "../src/core/tasks/forge-review.ts";
import { startDaemonLoop } from "../src/daemon/loop.ts";
import { processAllApprovedTasks } from "../src/daemon/processor.ts";
import { rmRoot } from "./helpers/rm-root.ts";

vi.mock("../src/core/bootstrap/reconciliation.ts", () => ({
  reconcileStuckPushedTasks: vi.fn(async () => ({ reconciled: 0 }))
}));
vi.mock("../src/core/bootstrap/steering-recovery.ts", () => ({
  recoverStoppedStructuredAttempts: vi.fn()
}));
vi.mock("../src/core/projects/quality-gate-generation.ts", () => ({
  reconcileStaleQualityGates: vi.fn()
}));
vi.mock("../src/core/tasks/forge-review.ts", () => ({ refreshForgeReviews: vi.fn() }));
vi.mock("../src/daemon/processor.ts", () => ({ processAllApprovedTasks: vi.fn(async () => []) }));

vi.mock("../src/autonomy/power.ts", () => ({ fullWake: vi.fn(async () => true) }));

describe("daemon loop", () => {
  let root: string;
  const summary = { scanned: 0, ready: 0, changesRequested: 0, staleOrUnverified: 0, skipped: 0, failed: 0 };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-daemon-loop-"));
    await ensureHarnessRepository(root);
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rmRoot(root);
  });

  it("defers background work during dark wake and resumes on the next full wake", async () => {
    vi.mocked(fullWake).mockResolvedValueOnce(false);
    vi.mocked(refreshForgeReviews).mockResolvedValue(summary);
    const daemon = startDaemonLoop({ root, intervalMs: 100, autonomy: false });
    try {
      await vi.waitFor(() => expect(fullWake).toHaveBeenCalledOnce());
      expect(refreshForgeReviews).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() => expect(processAllApprovedTasks).toHaveBeenCalled());
    } finally {
      await daemon.stop();
    }
  });

  it("skips overlapping ticks, recovers after a failed sweep, and waits for shutdown", async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: (result: typeof summary) => void;
    const first = new Promise<typeof summary>((_resolve, reject) => { rejectFirst = reject; });
    const second = new Promise<typeof summary>((resolve) => { resolveSecond = resolve; });
    const refresh = vi.mocked(refreshForgeReviews);
    refresh.mockReturnValueOnce(first).mockReturnValueOnce(second).mockResolvedValue(summary);
    const onError = vi.fn();
    const daemon = startDaemonLoop({ root, intervalMs: 100, autonomy: false, onError });

    try {
      await vi.advanceTimersByTimeAsync(350);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledOnce();
      expect(processAllApprovedTasks).not.toHaveBeenCalled();

      const error = new Error("Forge request failed");
      rejectFirst(error);
      await vi.advanceTimersByTimeAsync(50);
      expect(onError).toHaveBeenCalledExactlyOnceWith(error);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
      expect(refresh).toHaveBeenCalledTimes(2);

      const stopped = vi.fn();
      const firstStop = daemon.stop().then(stopped);
      const secondStop = daemon.stop().then(stopped);
      await vi.advanceTimersByTimeAsync(400);
      expect(stopped).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledTimes(2);

      resolveSecond(summary);
      await Promise.all([firstStop, secondStop]);
      expect(stopped).toHaveBeenCalledTimes(2);
      expect(processAllApprovedTasks).not.toHaveBeenCalled();
    } finally {
      rejectFirst(new Error("Sweep ended during test cleanup"));
      resolveSecond(summary);
      await daemon.stop();
    }
  });
});
