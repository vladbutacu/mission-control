import { once } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { expect, it, vi } from "vitest";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");

// Instrument the actual sandboxed child. No hook or alternate clock is exposed by the service.
const harness = vi.hoisted(() => ({ source: "", child: undefined as ChildProcess | undefined }));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn(program: string, args: string[], options: SpawnOptions) {
    if (program === "/usr/bin/sandbox-exec" && harness.source) {
      const index = args.indexOf("--experimental-strip-types");
      if (index < 0) throw Error("Source worker required");
      args.splice(index, 0, "--import=data:text/javascript;base64," + Buffer.from(harness.source).toString("base64"));
    }
    harness.child = original.spawn(program, args, options);
    return harness.child;
  } };
});

const load = `
  import { createRequire } from "node:module";
  const prototype = createRequire(process.argv[1])("@journeyapps/sqlcipher").Database.prototype;
  const run = prototype.run;
`;

const phases = {
  intent: "UPDATE deletion_authority SET pending=?",
  account: "UPDATE deletion_seal SET token=?",
  completion: "UPDATE deletion_authority SET seal=?,pending=NULL",
};
for (const [phase, prefix] of Object.entries(phases)) {
  for (const stage of ["before", "after"]) {
    mac(`restarts after a crash ${stage} the ${phase} commit`, async () => {
      const { launch } = await fixture();
      harness.source = load + `
        let armed;
        prototype.run = function(sql, params, done) {
          if (sql.startsWith("${prefix}")) armed = this;
          if (armed === this && sql === "COMMIT") {
            if ("${stage}" === "before") process.kill(process.pid, "SIGKILL");
            return run.call(this, sql, params, function(error) {
              if (!error) process.kill(process.pid, "SIGKILL");
              done.call(this, error);
            });
          }
          return run.call(this, sql, params, done);
        };
      `;
      const worker = await launch(true);
      harness.source = "";
      const exit = once(harness.child!, "exit");
      expect(await worker.memory(fact(0, "west"))).toMatchObject({ revision: 1 });
      const proposal = await worker.suggest({ lease: { scope, epoch: 0 }, request: "Forget place", subject: "plan",
        citations: [], change: { action: "forget", target: 1, expectedRevision: 1, requestId: "remove" } });
      expect((await worker.review(proposal.proposal!.ref, () => true)).status).not.toBe("forgotten");
      expect(await exit).toEqual([null, "SIGKILL"]);
      await worker.exited;
      const committed = phase !== "intent" || stage === "after";
      for (let attempt = 0; attempt < 2; attempt++) {
        const resumed = await launch();
        expect(await resumed.memory({ op: "inspect", scope, subject: "plan" })).toMatchObject({
          status: "ok", revision: committed ? 2 : 1, items: committed ? [] : [{ assertion: { value: "west" } }],
        });
        expect((await resumed.memory(fact(committed ? 2 : 1, "west"))).status).toBe(committed ? "conflict" : "ok");
        await resumed.stop();
        if (!committed) break;
      }
    });
  }
}
