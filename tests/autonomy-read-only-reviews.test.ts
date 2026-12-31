import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withJobClaims } from "../src/autonomy/claim-store.ts";
import { jobClaimKey } from "../src/autonomy/job-identity.ts";
import { listJobReviewsReadOnly } from "../src/autonomy/runtime.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { acquireClaim, enqueueClaim, markDispatched } from "../src/core/storage/claims.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mc-read-reviews-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("does not create an absent ledger and rejects an incomplete ledger", async () => {
  const dir = join(root, "data/autonomy-claims");
  expect(await listJobReviewsReadOnly(root)).toEqual([]);
  await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(dir);
  await expect(listJobReviewsReadOnly(root)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(dir)).toEqual([]);
});

it("rejects a missing data directory instead of treating it as an absent optional ledger", async () => {
  await rm(join(root, "data"), { recursive: true });
  await expect(listJobReviewsReadOnly(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reads expired dispatches without changing the ledger", async () => {
  const key = jobClaimKey("synthetic-job", "manual:test");
  await withJobClaims(root, async tx => {
    await enqueueClaim(tx, key, 0);
    const lease = (await acquireClaim(tx, key, 0, 10))!;
    await markDispatched(tx, lease, 1);
  });
  const dir = join(root, "data/autonomy-claims");
  const before = await readFile(join(dir, "ledger"));
  expect(await listJobReviewsReadOnly(root)).toMatchObject([{ jobId: "synthetic-job" }]);
  expect(await readFile(join(dir, "ledger"))).toEqual(before);
  expect((await readdir(dir)).sort()).toEqual(["key", "ledger"]);
});
