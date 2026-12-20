import { ledger } from "../../src/assistant/automation-ledger.ts";
import { activateCatalog } from "../../src/assistant/automation-upgrade.ts";
import type { Watch } from "../../src/assistant/automation-watch.ts";

interface Crash {
  path: string;
  syntheticKey: string;
  watch: Watch;
  now: number;
  boundary: "staged" | "uncommitted" | "committed";
}

process.once("message", async ({ path, syntheticKey, watch, now, boundary }: Crash) => {
  const store = { path, key: Buffer.from(syntheticKey, "hex"), create: false };
  await ledger(store)(async tx => {
    await activateCatalog({
      ...tx,
      async run(sql, values) {
        if (sql.startsWith("INSERT INTO private_catalog") && boundary === "staged") process.exit(71);
        return tx.run(sql, values);
      },
    }, 0, { version: 2, actions: [] }, [{ watch, wake: { kind: "change", revision: 1 }, paused: false }], () => now);
    if (boundary === "uncommitted") process.exit(72);
  });
  process.exit(73);
});
