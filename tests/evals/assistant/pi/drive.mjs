import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import process from "node:process";

// Only the trusted host may supply the isolated launcher and content-pinned bundle.
export function isolatedDriver(launcher, bundle) {
  return async ({ input, tools, next, execute, signal }) => {
    const child = spawn("/bin/bash", [launcher, bundle], {
      env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exit = once(child, "exit");
    const abort = () => child.kill();
    signal.addEventListener("abort", abort, { once: true });
    const push = value => child.stdin.write(JSON.stringify(value) + "\n");
    let waiting = false;
    let terminal = false;
    let done = false;
    try {
      push({ input, tools });
      for await (const line of createInterface({ input: child.stdout })) {
        signal.throwIfAborted();
        const message = JSON.parse(line);
        if (message.next && !waiting && !terminal) {
          waiting = true;
          push(await next());
        } else if (message.execute && waiting) {
          waiting = false;
          const result = execute(message.execute);
          terminal = result.terminate;
          push(result);
        } else if (message.done && terminal && !done) {
          done = true;
        } else {
          throw Error("unexpected driver transition");
        }
      }
      if ((await exit)[0] !== 0 || !done) throw Error("Pi did not complete");
    } finally {
      signal.removeEventListener("abort", abort);
      child.kill();
    }
  };
}
