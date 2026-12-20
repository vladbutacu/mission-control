import { acquireClaim, claimSchema, type ClaimKey } from "../../src/core/storage/claims.ts";
import { withTransaction } from "../../src/core/storage/transactions.ts";

interface Attempt {
  path: string;
  syntheticKey: string;
  key: ClaimKey;
  now: number;
}

process.on("message", async ({ path, syntheticKey, key, now }: Attempt) => {
  const store = {
    path, key: Buffer.from(syntheticKey, "hex"), create: false,
    migrations: [async () => { throw Error("Expected initialized fixture"); }, claimSchema],
  };
  const lease = await withTransaction(store, tx => acquireClaim(tx, key, now, 10));
  process.send!(lease ?? null);
});
process.send!("ready");
