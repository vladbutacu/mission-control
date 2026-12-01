import { createServer } from "node:http";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import process from "node:process";
import { URL } from "node:url";

const root = process.env.HARNESS_ROOT;
const { CRASH_AT: boundary, CRASH_TASK: taskId, LOCAL_FORGE: forge } = process.env;
const stopAbruptly = () => process.kill(process.pid, "SIGKILL");
const { rename, writeFile } = fs;

fs.rename = async (source, destination) => {
  await rename(source, destination);
  if (path.basename(destination) !== "tasks.json" || !taskId) return;
  const tasks = JSON.parse(await fs.readFile(destination, "utf8"));
  const task = tasks.find(({ id }) => id === taskId);
  if (boundary === "plan" && task?.workflowRun?.planDecision?.status === "pending") stopAbruptly();
  if (boundary === "approval" && task?.workflowRun?.planDecision?.status === "approved") stopAbruptly();
  if (boundary === "handoff" && task?.workflowRun?.currentStepId === "handoff") stopAbruptly();
};

fs.writeFile = async (file, contents, ...args) => {
  await writeFile(file, contents, ...args);
  if (boundary === "push" && path.basename(file) === "summary.md" &&
      String(contents).trim() === "Missing payload returns a stable error.") stopAbruptly();
};
syncBuiltinESMExports();

const fetchLocal = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.origin !== "https://api.github.com") throw new Error("Unexpected external request to " + url.origin);
  const response = await fetchLocal(forge + url.pathname + url.search, init);
  if (boundary === "pr" && url.pathname.endsWith("/pulls") && init?.method === "POST" && response.status === 201) {
    stopAbruptly();
  }
  if (boundary === "ready" && url.pathname === "/graphql" && init?.method === "POST" && response.ok) {
    stopAbruptly();
  }
  return response;
};

const { reconcileInterruptedTasks, reconcileStuckPushedTasks } = await import("../../src/core/bootstrap/reconciliation.ts");
const { startDaemonLoop } = await import("../../src/daemon/loop.ts");
const { createServer: createApp } = await import("../../src/server/app.ts");
await reconcileInterruptedTasks(root);
await reconcileStuckPushedTasks(root);

const server = createServer(createApp({ root }));
const daemon = startDaemonLoop({ root, intervalMs: 100, autonomy: false });
server.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));
process.on("SIGTERM", async () => {
  await daemon.stop();
  server.close(() => process.exit(0));
});
