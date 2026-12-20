import { runAutonomyJob } from "../../src/autonomy/jobs.ts";
import { AUTONOMY_JOB_HANDLERS } from "../../src/autonomy/registry.ts";

const [root, jobId, scheduledAt] = process.argv.slice(2);
if (!root || !jobId || !process.send) throw Error("Missing dispatch fixture");
AUTONOMY_JOB_HANDLERS[jobId] = async () => {
  process.send!("entered");
  return new Promise<never>(() => setInterval(() => {}, 60000));
};
await runAutonomyJob(root, jobId, scheduledAt ? { scheduledAt } : {});
