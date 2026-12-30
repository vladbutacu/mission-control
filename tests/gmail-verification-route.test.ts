import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createGoogleRouter } from "../src/server/routes/google.ts";
import type { GoogleConnectors } from "../src/connectors/google/index.ts";

it("accepts only same-origin mailbox decisions and never accepts a supplied destination or message", async () => {
  const verifyMailbox = vi.fn(async () => ({ state: "verified" }));
  const app = express().use(express.json()).use(createGoogleRouter({ verifyMailbox } as unknown as GoogleConnectors));
  const path = "/accounts/one/reply/verification";
  const post = (body: object, origin = "http://localhost:4827") => request(app).post(path)
    .set({ Host: "localhost:4827", Origin: origin }).send(body);
  await post({ action: "preview" }, "https://example.test").expect(403);
  for (const body of [{ action: "send" }, { action: "send", ref: "abc", to: "other@test.invalid" },
    { action: "preview", body: "changed" }, { action: "cancel", ref: "" }, { action: "confirm" }]) {
    await post(body).expect(400);
  }
  expect(verifyMailbox).not.toHaveBeenCalled();
  for (const body of [{ action: "preview" }, { action: "send", ref: "abc" }, { action: "cancel", ref: "abc" }, { action: "reconcile" }]) {
    await post(body).expect("Cache-Control", "no-store").expect(200, { state: "verified" });
    expect(verifyMailbox).toHaveBeenLastCalledWith("one", body);
  }
});

it("limits mailbox verification before calling the provider", async () => {
  const verifyMailbox = vi.fn(async () => ({ state: "no-thread" }));
  const app = express().use(express.json()).use(createGoogleRouter({ verifyMailbox } as unknown as GoogleConnectors));
  const preview = () => request(app).post("/accounts/one/reply/verification")
    .set({ Host: "localhost:4827", Origin: "http://localhost:4827" }).send({ action: "preview" });
  for (let count = 0; count < 30; count++) await preview().expect(200);
  await preview().expect(429);
  expect(verifyMailbox).toHaveBeenCalledTimes(30);
});
