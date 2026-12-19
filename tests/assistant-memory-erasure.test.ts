import { readFile, readdir, writeFile } from "node:fs/promises";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");
const query = { lease: { scope, epoch: 0 }, request: "Where is the plan?", subject: "plan", citations: [] };
const change = { action: "forget", target: 1, expectedRevision: 1, requestId: "remove" } as const;

async function prepare() {
  const { launch, options } = await fixture();
  const worker = await launch(true);
  expect(await worker.memory(fact(0, "west"))).toMatchObject({ revision: 1 });
  const proposal = await worker.suggest({ ...query, change });
  expect(proposal.status).toBe("ready");
  const path = join(options.root, (await readdir(options.root)).find(name => name.startsWith("memory-"))!);
  const stale = await readFile(path);
  return { launch, options, path, stale, worker, ref: proposal.proposal!.ref };
}

mac("locks an enrollment restored from before approved Forget", async () => {
  const { launch, path, stale, worker, ref } = await prepare();
  expect(await worker.review(ref, () => true)).toMatchObject({ status: "forgotten" });
  await worker.stop();
  await writeFile(path, stale);
  await expect(launch()).rejects.toMatchObject({ status: "blocked" });
});

function database(path: string, key: Buffer, version: number) {
  return { path, key, create: false, migrations: Array.from({ length: version }, () => async () => {}) };
}

mac("imports an unsealed enrollment once and blocks a previous worker after restart", async () => {
  const { launch, path, options, worker } = await prepare();
  await worker.stop();
  const { root, key, enrollments } = options;
  const owner = database(join(root, "owner.db"), key, 2);
  const registry = database(join(root, "advice.db"), key, 3);
  const account = database(path, enrollments[0].key, 6);
  await withTransaction(owner, tx => tx.run("PRAGMA user_version=1"));
  await withTransaction(registry, tx => tx.run("DROP TABLE deletion_authority"));
  await withTransaction(account, async tx => {
    for (const table of ["decision_origins", "review_origins", "origin_links", "origin_history", "deletion_seal"]) {
      await tx.run("DROP TABLE " + table);
    }
  });
  const old = database(owner.path, key, 1);
  await expect(launch(true)).rejects.toMatchObject({ status: "blocked" });
  await expect(withTransaction(old, tx => tx.all("SELECT 1"))).resolves.toHaveLength(1);
  const resumed = await launch();
  expect((await resumed.suggest(query)).evidence).toMatchObject([{ assertion: { value: "west" } }]);
  await resumed.stop();
  await expect(withTransaction(old, tx => tx.all("SELECT 1"))).rejects.toThrow("Unsupported");
  await withTransaction(registry, tx => tx.run("DROP TABLE deletion_authority"));
  await expect(launch()).rejects.toMatchObject({ status: "blocked" });
});

mac("rejects a current seal copied onto the pre-deletion history", async () => {
  const { launch, path, stale, options, worker, ref } = await prepare();
  expect(await worker.review(ref, () => true)).toMatchObject({ status: "forgotten" });
  await worker.stop();
  const account = database(path, options.enrollments[0].key, 6);
  const [seal] = await withTransaction(account, tx => tx.all<{ token: string }>("SELECT token FROM deletion_seal"));
  await writeFile(path, stale);
  await withTransaction(account, tx => tx.run("UPDATE deletion_seal SET token=?", [seal!.token]));
  await expect(launch()).rejects.toMatchObject({ status: "blocked" });
});

mac("preserves the original history when confirmation fails", async () => {
  const { launch, worker, ref } = await prepare();
  expect((await worker.review(ref, () => false)).status).toBe("blocked");
  await worker.stop();
  expect((await (await launch()).suggest(query)).evidence).toMatchObject([{ assertion: { value: "west" } }]);
});

mac.each(["DELETE FROM deletion_authority", "UPDATE deletion_authority SET seal=lower(hex(randomblob(32)))",
  "UPDATE deletion_authority SET pending='{}'"])("rejects damaged registry data after %s", async mutation => {
  const { launch, options, worker } = await prepare();
  await worker.stop();
  await withTransaction(database(join(options.root, "advice.db"), options.key, 3), tx => tx.run(mutation));
  await expect(launch()).rejects.toMatchObject({ status: "blocked" });
});

mac.each(["DELETE FROM deletion_seal", "UPDATE deletion_seal SET token='invalid'",
  "INSERT INTO deletion_seal SELECT * FROM deletion_seal"])("rejects damaged account data after %s", async mutation => {
  const { launch, options, path, worker } = await prepare();
  await worker.stop();
  await withTransaction(database(path, options.enrollments[0].key, 6), tx => tx.run(mutation));
  await expect(launch()).rejects.toMatchObject({ status: "blocked" });
});
