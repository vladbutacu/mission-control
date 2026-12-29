import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { it } from "vitest";
import { dashboardAccess } from "../src/server/dashboard-access.ts";
import { startListening } from "../src/server/listen.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

it("permits framing only the same origin ticket workspace", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ticket-panes-headers-"));
  await ensureHarnessRepository(root);
  const access = dashboardAccess(root);
  const app = express();
  app.get("/", (_req, res) => res.send("dashboard"));
  const server = await startListening(access.protect(app), 0, "127.0.0.1");
  try {
    await access.initialize((server.address() as AddressInfo).port);
    const api = request(server);
    await api.get("/?ticketPane=1").expect("X-Frame-Options", "SAMEORIGIN");
    await api.get("/").expect("X-Frame-Options", "DENY");
    await api.get("/api/state?ticketPane=1").expect("X-Frame-Options", "DENY");
    await api.post("/?ticketPane=1").expect("X-Frame-Options", "DENY");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
