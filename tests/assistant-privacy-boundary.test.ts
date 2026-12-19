import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { expect, it, onTestFinished, vi } from "vitest";
import { startAdvisoryService, startPrivateViewer } from "../src/assistant/service/supervisor.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { probe } from "./evals/assistant/splash/probe.ts";

it("keeps a failed synthetic Splash transport out of diagnostics and alternate routes", async () => {
  const marker = randomUUID();
  const send = vi.fn(async () => { throw Error(marker); });
  const alternate = vi.fn(async () => ({ status: 503, body: marker }));
  const splash = { tool: "splash", destination: "https://splash.invalid/v1", model: "qwen4-pi",
    verified: true, peer: "fixture-pin", send };
  const pool = [splash, { ...splash, tool: "other", send: alternate }];
  const methods = ["log", "info", "warn", "error", "debug", "trace", "dir"] as const;
  const diagnostics = [
    ...methods.map(method => vi.spyOn(console, method).mockImplementation(() => {})),
    vi.spyOn(process.stdout, "write").mockReturnValue(true),
    vi.spyOn(process.stderr, "write").mockReturnValue(true),
  ];
  try {
    expect(await probe(pool, true)).toBe("unavailable");
    splash.destination = "https://other.invalid/v1";
    expect(await probe(pool, true)).toBe("binding");
    expect(diagnostics.some(spy => spy.mock.calls.length > 0)).toBe(false);
  } finally {
    for (const spy of diagnostics) spy.mockRestore();
  }
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { model: "qwen4-pi", prompt: "ping", redirect: "error" }, expect.any(AbortSignal));
  expect(alternate).not.toHaveBeenCalled();
});

it.runIf(process.platform === "darwin")("isolates engineering state from a populated private Inbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "engineering-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await ensureHarnessRepository(root);
  const state = await realpath(await mkdtemp(join(tmpdir(), "mc-advisory-")));
  const key = randomBytes(32);
  onTestFinished(async () => {
    key.fill(0);
    await rm(state, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  const worker = await startAdvisoryService({ root: state, key, enabled: true, create: true });
  onTestFinished(worker.stop);
  const viewer = await startPrivateViewer(worker);
  onTestFinished(viewer.stop);
  const change = { id: randomUUID(), text: randomUUID(), proposal: randomUUID(), revision: 1 };
  const markers = [change.id, change.text, change.proposal, viewer.issueGrant().code, key.toString("hex")];
  const check = (bytes: Buffer) => {
    for (const marker of markers) {
      expect(bytes.includes(marker)).toBe(false);
      expect(bytes.includes(Buffer.from(marker, "utf16le"))).toBe(false);
    }
  };
  check(Buffer.from(JSON.stringify(await worker.submit(change))));
  expect((await worker.read()).items[0]?.text === change.text).toBe(true);
  vi.stubEnv("HARNESS_SAM_SIMULATION", undefined);
  vi.stubEnv("HARNESS_SAM_VIEWER_ORIGIN", viewer.origin);
  const api = request(createServer({ root, testMode: true }));
  const projection = await api.get("/api/state").expect(200);
  expect(projection.headers["x-sam-viewer-origin"]).toBe(viewer.origin);
  expect(projection.body).not.toHaveProperty("assistant");
  const unavailable = await api.get("/api/assistant").expect(404);
  for (const response of [projection, unavailable]) check(Buffer.from(JSON.stringify([response.headers, response.text])));
  const denied = await fetch(viewer.origin + "/v1/inbox", {
    method: "POST", headers: { Origin: viewer.origin }, redirect: "error",
  });
  expect(denied.status).toBe(401);
  expect(denied.headers.get("cache-control")).toBe("no-store");
  check(Buffer.from(await denied.arrayBuffer()));
  for (const dir of [root, state]) {
    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(file => file.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) check(await readFile(join(file.parentPath, file.name)));
  }
});
