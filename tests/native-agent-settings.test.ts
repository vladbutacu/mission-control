import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { nativeCodingTicket } from "./helpers/native-agent-ticket.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ChatGptPlan } from "../src/core/native-agent/chatgpt.ts";
import { createNativeAgentRouter } from "../src/server/routes/native-agent.ts";

it("returns settings sign-ins to the agent settings and ticket-originated sign-ins to their ticket", async () => {
  const box = await mkdtemp(path.join(tmpdir(), "mc-plan-settings-"));
  try {
    const { root, id } = await nativeCodingTicket(box);
    const plan = new ChatGptPlan(root, new MemoryConnectorVault());
    let state: string | null = null;
    const app = express()
      .use(express.json())
      .use(
        "/api",
        createNativeAgentRouter({ root }, plan, async (url) => {
          state = new URL(url).searchParams.get("state");
        })
      );
    await request(app).post("/api/native-agent/sign-in").send({}).expect(200);
    const settingsState = state;
    await request(app).post("/api/native-agent/sign-in").send({ ticket: id }).expect(200);
    for (const [attempt, destination] of [
      [settingsState, "/#/settings?section=tools&tool=mission-control"],
      [state, "/#/task/" + id]
    ] as const) {
      await request(app)
        .get("/api/native-agent/callback")
        .query({ state: attempt, error: "access_denied" })
        .expect(303)
        .expect("Location", destination);
    }
    await request(app).post("/api/native-agent/sign-in").send({ ticket: "unknown" }).expect(400);
  } finally {
    await rm(box, { recursive: true, force: true });
  }
});
