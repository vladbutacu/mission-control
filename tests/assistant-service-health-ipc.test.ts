import { expect, it, vi } from "vitest";
import { fixture } from "./helpers/assistant-memory-storage.ts";

let invalid: object | undefined;
let corrupt: ((health: Record<string, unknown>) => void) | undefined;

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn(...args: Parameters<typeof original.spawn>) {
    const child = original.spawn(...args);
    child.on("message", reply => {
      if (!reply || typeof reply !== "object" || !("value" in reply)) return;
      if (invalid) {
        Reflect.deleteProperty(reply, "value");
        Object.assign(reply, invalid);
        return;
      }
      const value = reply.value;
      if (!value || typeof value !== "object") return;
      const data = "health" in value ? value.health : value;
      if (data && typeof data === "object" && "epoch" in data) corrupt?.(data);
    });
    return child;
  } };
});

const mac = it.runIf(process.platform === "darwin");

mac("rejects unrecognized startup health fields", async () => {
  const { launch } = await fixture();
  corrupt = health => { health["detail"] = "private"; };
  try { await expect(launch(true)).rejects.toMatchObject({ status: "blocked" }); }
  finally { corrupt = undefined; }
});

mac.each(["health", "read", "submit"] as const)("retires a worker after invalid %s health", async action => {
  const { launch } = await fixture();
  const worker = await launch(true);
  corrupt = health => {
    if (action === "read") health["epoch"] = "e1947fe7-e8b3-43c2-91fa-c0c08e2567ad";
    else if (action === "submit") health["detail"] = "private";
    else health["lastSuccess"] = -1;
  };
  try {
    const call = action === "submit" ? worker.submit({ id: "m", revision: 1, text: "test", proposal: "check" }) : worker[action]();
    await expect(call).rejects.toThrow("locked");
  } finally { corrupt = undefined; }
  await expect(worker.inbox()).rejects.toThrow();
  await worker.exited;
});

mac.each([{ error: "private" }, { erased: null }, { loss: { epoch: 1 } }])(
  "redacts malformed replies and stops the worker for %j", async fault => {
  const { launch } = await fixture();
  const worker = await launch(true);
  invalid = fault;
  try { await expect(worker.health()).rejects.toThrow("locked"); }
  finally { invalid = undefined; }
  await worker.exited;
});
