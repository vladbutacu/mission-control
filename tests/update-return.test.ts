import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dashboardAccess } from "../src/server/dashboard-access.ts";
import { claimAttempt, transition } from "../scripts/update-record.mjs";
import { updateReturnRoute } from "../src/core/system/update-route.ts";

describe("update sign in", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "mc-return-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  it("only issues a one use proof for the active updater and returns to a safe route", async () => {
    const access = dashboardAccess(dir);
    await access.initialize(4827);
    const app = access.protect(express());
    const token = await readFile(path.join(dir, "data/auth/token"), "utf8");
    const a = claimAttempt(dir, "1.0.0", "2.0.0", "now", path.join(dir, "active"))!;
    transition(dir, a.id, { stage: "starting" });
    const host = "127.0.0.1:4827";
    const issue = (authorization?: string) => {
      const req = request(app).post("/auth/update-proof").set("Host", host);
      if (authorization) req.set("Authorization", authorization);
      return req.send({ id: a.id, route: "/#/settings/about" });
    };
    expect((await issue()).status).toBe(403);
    expect((await issue("Bearer wrong")).status).toBe(403);
    const result = await issue("Bearer " + token);
    expect(result.status).toBe(200);
    const proof = new URL(result.body.url).hash.slice(1);
    const redeem = (origin: string) => request(app).post("/auth/update/complete")
      .set("Host", host).set("Origin", origin).send({ proof });
    expect((await redeem("http://example.org")).status).toBe(403);
    const signedIn = await redeem("http://" + host);
    expect(signedIn.body).toEqual({ route: "/#/settings/about" });
    expect(signedIn.headers["set-cookie"]).toBeDefined();
    expect((await redeem("http://" + host)).status).toBe(403);
  });
  it("rejects external and malformed return destinations", () => {
    for (const route of ["https://example.org", "//example.org", "/#/x<script>", "/?next=evil"]) {
      expect(updateReturnRoute(route)).toBe("/");
    }
  });
});
