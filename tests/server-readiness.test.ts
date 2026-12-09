import express from "express";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { createStartupGate, startListening } from "../src/server/listen.ts";

it.each([true, false])("holds requests until startup resolves to %s", async (ready) => {
  const app = express();
  let handled = false;
  app.get("/", (_req, res) => { handled = true; res.send("ready"); });
  const gate = createStartupGate(app);
  const server = await startListening(gate.app, 0, "127.0.0.1");
  try {
    const port = (server.address() as AddressInfo).port;
    const received = new Promise<void>((resolve) => { server.once("request", () => resolve()); });
    const response = new Promise<number>((resolve, reject) => {
      const req = get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
    });
    await received;
    expect(handled).toBe(false);
    gate.finish(ready);
    expect(await response).toBe(ready ? 200 : 503);
    expect(handled).toBe(ready);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
