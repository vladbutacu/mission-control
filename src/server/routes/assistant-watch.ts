import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { confirmedEntry, confirmedEvent, reviewWatch } from "../../assistant/automation-grant.ts";
import type { WatchPort } from "../../assistant/automation-watch.ts";
import { safeRootPath, withFileLock } from "../../core/infra/fs.ts";
import { containedPath } from "../../core/paths/contained.ts";
import { uuid } from "../../shared/assistant-simulation.ts";
import { reviewProjection } from "./assistant-review.ts";

const feedback = "data/state/sam-feedback.json";

export function confirmedReview(directory: string, owner: string, clock: () => number): WatchPort {
  const root = realpathSync(directory);
  const temp = realpathSync(tmpdir());
  if (temp === "/" || root === temp || !containedPath(temp, root) || !uuid(owner)) throw Error("Disposable owner required");
  const source = reviewProjection(root);

  async function active() {
    if (process.env["HARNESS_SAM_ACTIVATION"] !== "1") return;
    const session = JSON.parse(await readFile(safeRootPath(root, feedback), "utf8"));
    if (session?.sessionId !== owner) return;
    const grant = source.current();
    if (!grant) return;
    const entry = confirmedEntry(root, owner, grant, clock());
    if (entry?.mode === "paused" || entry?.mode === "retired") return;
    if (!entry) return confirmedEvent(root, owner, grant, clock());
    const watch = reviewWatch(owner, entry);
    if (watch.project !== grant.enrollment || watch.target !== grant.resource || watch.generation !== grant.generation) return;
    return { watch, earliest: entry.draft.scope.revision };
  }

  return {
    current: work => withFileLock(root, feedback, async () => {
      const current = await active();
      return current && work(current.watch);
    }),
    async observe(watch, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const before = await active();
      if (!before || !isDeepStrictEqual(before.watch, watch)) return;
      const result = await source.read(signal);
      if (!result || !isDeepStrictEqual(before, await active())) return;
      signal?.throwIfAborted();
      const { revision, payload } = result.item;
      if (payload.workflowDigest !== watch.workflowDigest || revision < before.earliest) return;
      return { revision, waiting: payload.status === "in_review" && payload.reason === "awaiting_review" };
    },
  };
}
