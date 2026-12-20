import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createServer } from "../src/server/app.ts";
import { readServerInfo } from "../src/server/control.ts";
import { startListening } from "../src/server/listen.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

describe("startListening", () => {
  let root: string;
  // Track every bound server so afterEach can close them and avoid leaking
  // handles (which would hang the vitest process between files).
  const bound: Server[] = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-listen-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await Promise.all(
      bound.map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve()))
      )
    );
    bound.length = 0;
    await rm(root, { recursive: true, force: true });
  });

  it("resolves only once the socket is actually bound and serving", async () => {
    const server = await startListening(createServer({ root, testMode: true }), 0, "127.0.0.1");
    bound.push(server);

    // The promise must not have resolved before the bind completed.
    expect(server.listening).toBe(true);
    const address = server.address() as AddressInfo;
    expect(typeof address.port).toBe("number");
    expect(address.port).toBeGreaterThan(0);
  });

  it.each(["available", "missing"])("starts and stops without running Grok MCP setup when Grok is %s", async availability => {
    const shell = path.join(root, "test-shell");
    const calls = path.join(root, "grok-calls");
    if (availability === "available") {
      // Resolve commands only on the test PATH, without loading a real login profile.
      await writeFile(shell, '#!/bin/sh\nexec /bin/sh -c "$2" "$3" "$4"\n', { mode: 0o755 });
      await writeFile(path.join(root, "grok"), '#!/bin/sh\necho "$@" >> "$HOME/grok-calls"\necho "[]"\n', { mode: 0o755 });
    }
    const stopWhenReady = `
      const log = console.log;
      console.log = (...args) => {
        log(...args);
        if (String(args[0]).startsWith("UI served at:") && !process.emit("SIGINT")) {
          throw Error("Shutdown handler missing at readiness");
        }
      };
      await import("./src/server/index.ts");
    `;
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      "--experimental-strip-types", "--input-type=module", "--eval", stopWhenReady
    ], {
      env: {
        PATH: root, SHELL: shell, HOME: root, HARNESS_ROOT: root,
        HARNESS_AUTONOMY: "0", HARNESS_VAULT: "memory", PORT: "0"
      },
      timeout: 12_000
    });
    expect(stdout).toContain("Shutting down Mission Control (SIGINT)");
    expect(await readServerInfo(root)).toBeNull();
    expect(stderr).not.toContain("Grok MCP setup skipped");
    await expect(readFile(calls, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);

  it("rejects when the port is already in use, so a second startup never reaches writeServerInfo", async () => {
    // First server owns the port.
    const first = await startListening(createServer({ root, testMode: true }), 0, "127.0.0.1");
    bound.push(first);
    const takenPort = (first.address() as AddressInfo).port;

    // A second startup against the same host:port must fail the bind. Because
    // startListening rejects here, index.ts aborts before writeServerInfo, so
    // the live first server's server.json can never be overwritten with a
    // soon-to-be-dead pid that would strand it beyond `mission-control stop`.
    await expect(
      startListening(createServer({ root, testMode: true }), takenPort, "127.0.0.1")
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});
